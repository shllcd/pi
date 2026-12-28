import ast
import asyncio
import base64
import builtins
import hashlib
import inspect
import io
import json
import linecache
import os
import signal
import socket
import sys
import threading
import traceback
import types
import uuid

try:
    import cloudpickle
except Exception:
    cloudpickle = None

MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
INTERNAL_NAMES = {"tools"}
LOCK_TYPES = (
    type(threading.Lock()),
    type(threading.RLock()),
    type(threading.Condition()),
    type(threading.Event()),
    type(threading.Semaphore()),
    type(threading.BoundedSemaphore()),
)


class StreamWriter:
    def __init__(self, runtime, kind, original):
        self.runtime = runtime
        self.kind = kind
        self.original = original
        self.encoding = "utf-8"
        self.errors = "replace"
        self.buffer = original.buffer

    def write(self, text):
        if not isinstance(text, str):
            text = str(text)
        if text:
            self.runtime.send({"event": self.kind, "id": self.runtime.active_id, "text": text})
        return len(text)

    def flush(self):
        try:
            self.original.flush()
        except Exception:
            pass

    def isatty(self):
        return False


class BindingVisitor(ast.NodeVisitor):
    def __init__(self):
        self.bindings = {}

    def bind(self, node, operation):
        if isinstance(node, ast.Name):
            self.bindings.setdefault(node.id, operation)
        elif isinstance(node, (ast.Tuple, ast.List)):
            for item in node.elts:
                self.bind(item, operation)
        elif isinstance(node, ast.Starred):
            self.bind(node.value, operation)
        elif isinstance(node, (ast.Attribute, ast.Subscript)):
            root = node
            while isinstance(root, (ast.Attribute, ast.Subscript)):
                root = root.value
            if isinstance(root, ast.Name):
                self.bindings.setdefault(root.id, "mutate")

    def visit_body(self, node):
        for child in node.body:
            self.visit(child)
        for child in getattr(node, "orelse", []):
            self.visit(child)

    def visit_Assign(self, node):
        for target in node.targets:
            self.bind(target, "assign")
        self.visit(node.value)

    def visit_AnnAssign(self, node):
        if node.value is not None:
            self.bind(node.target, "assign")
            self.visit(node.value)

    def visit_AugAssign(self, node):
        self.bind(node.target, "assign")
        self.visit(node.value)

    def visit_Delete(self, node):
        for target in node.targets:
            self.bind(target, "delete")

    def visit_NamedExpr(self, node):
        self.bind(node.target, "assign")
        self.visit(node.value)

    def visit_For(self, node):
        self.bind(node.target, "assign")
        self.visit(node.iter)
        self.visit_body(node)

    visit_AsyncFor = visit_For

    def visit_With(self, node):
        for item in node.items:
            self.visit(item.context_expr)
            if item.optional_vars is not None:
                self.bind(item.optional_vars, "assign")
        self.visit_body(node)

    visit_AsyncWith = visit_With

    def visit_FunctionDef(self, node):
        self.bindings.setdefault(node.name, "def")
        for decorator in node.decorator_list:
            self.visit(decorator)

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node):
        self.bindings.setdefault(node.name, "class")
        for base in node.bases:
            self.visit(base)
        for decorator in node.decorator_list:
            self.visit(decorator)

    def visit_Lambda(self, node):
        return None

    def visit_ListComp(self, node):
        return None

    def visit_SetComp(self, node):
        return None

    def visit_DictComp(self, node):
        return None

    def visit_GeneratorExp(self, node):
        return None

    def visit_Import(self, node):
        for alias in node.names:
            name = alias.asname or alias.name.split(".")[0]
            self.bindings.setdefault(name, "import")

    def visit_ImportFrom(self, node):
        for alias in node.names:
            if alias.name == "*":
                self.bindings.setdefault("*", "import")
            else:
                self.bindings.setdefault(alias.asname or alias.name, "import")


class Runtime:
    def __init__(self):
        self.loop = None
        self.queue = None
        self.serve_task = None
        self.active_task = None
        self.active_id = None
        self.interrupted = False
        self.pending = {}
        self.cell_counter = 0
        self.namespace = {"__name__": "__main__", "__builtins__": builtins.__dict__}
        self.namespace["tools"] = self._tools()
        self.meta = {}
        self.last_snapshot_key = None
        self.write_lock = threading.Lock()

    def is_user_name(self, name):
        return not name.startswith("__") and name not in INTERNAL_NAMES

    def send(self, event):
        data = (json.dumps(event, default=str) + "\n").encode()
        with self.write_lock:
            view = memoryview(data)
            while view:
                try:
                    view = view[os.write(3, view):]
                except OSError:
                    return

    def _tools(self):
        runtime = self

        class Tools:
            def __getattr__(self, name):
                async def call(args=None, **kwargs):
                    payload = args if args is not None else kwargs
                    if not isinstance(payload, dict):
                        raise TypeError("tool arguments must be a dict")
                    return await runtime.host_request(name, payload)

                return call

        return Tools()

    async def host_request(self, name, args):
        rid = uuid.uuid4().hex
        future = self.loop.create_future()
        self.pending[rid] = future
        try:
            self.send({"event": "host_request", "rid": rid, "data": {"name": name, "args": args}})
            reply = await future
        finally:
            self.pending.pop(rid, None)
        if reply.get("status") == "ok":
            return reply.get("result")
        raise RuntimeError(reply.get("error", "tool call failed"))

    def error_event(self, rid, exc):
        frames = [
            frame
            for frame in traceback.walk_tb(exc.__traceback__)
            if not str(frame[0].f_code.co_filename).endswith("runtime.py")
        ]
        te = traceback.TracebackException(type(exc), exc, exc.__traceback__)
        te.stack = traceback.StackSummary.extract(frames)
        return {
            "event": "error",
            "id": rid,
            "ename": type(exc).__name__,
            "evalue": str(exc),
            "traceback": list(te.format()),
        }

    def handle_sigint(self, signum, frame):
        task = self.active_task
        if task is None or task.done():
            return
        self.interrupted = True
        running = asyncio.current_task(self.loop) if self.loop is not None else None
        if running is task:
            raise KeyboardInterrupt
        task.cancel()

    def request_interrupt(self, rid):
        task = self.active_task
        if task is None or task.done():
            return
        if rid is not None and rid != self.active_id:
            return
        if hasattr(signal, "pthread_kill"):
            signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)
            if self.loop is not None:
                self.loop.call_soon_threadsafe(lambda: None)
        elif self.loop is not None:
            self.loop.call_soon_threadsafe(task.cancel)

    def compile_cell(self, code, filename):
        linecache.cache[filename] = (len(code), None, code.splitlines(keepends=True), filename)
        tree = ast.parse(code, filename)
        visitor = BindingVisitor()
        visitor.visit(tree)
        bindings = visitor.bindings
        trailing = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            trailing = ast.Expression(tree.body.pop().value)
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        codes = []
        if tree.body:
            codes.append(compile(tree, filename, "exec", flags=flags, dont_inherit=True))
        if trailing is not None:
            codes.append(compile(trailing, filename, "eval", flags=flags, dont_inherit=True))
        return codes, trailing is not None, bindings

    async def run_codes(self, codes):
        value = None
        for code in codes:
            value = eval(code, self.namespace)
            if code.co_flags & inspect.CO_COROUTINE:
                value = await value
        return value

    def describe(self, value):
        desc = {"kind": type(value).__name__}
        if isinstance(value, types.ModuleType):
            desc["kind"] = "module"
            name = getattr(value, "__name__", None)
            if isinstance(name, str):
                desc["detail"] = name
        elif isinstance(value, types.FunctionType):
            desc["kind"] = "function"
            name = getattr(value, "__name__", None)
            if isinstance(name, str):
                desc["detail"] = name
        elif isinstance(value, type):
            desc["kind"] = "class"
            name = getattr(value, "__name__", None)
            if isinstance(name, str):
                desc["detail"] = name
        elif isinstance(value, types.BuiltinFunctionType):
            module = getattr(value, "__module__", None)
            name = getattr(value, "__name__", None)
            if isinstance(module, str) and isinstance(name, str):
                desc["detail"] = f"{module}.{name}"
            elif isinstance(name, str):
                desc["detail"] = name
        shape = getattr(value, "shape", None)
        if isinstance(shape, (tuple, list)) and all(isinstance(item, int) for item in shape):
            shape_list = list(shape)
            desc["shape"] = shape_list
            try:
                total = 1
                for item in shape_list:
                    total *= item
                desc["size"] = total
            except Exception:
                pass
        if "shape" not in desc and isinstance(value, (str, bytes, bytearray, list, tuple, dict, set, frozenset)):
            try:
                desc["size"] = len(value)
            except Exception:
                pass
        if "shape" in desc and not isinstance(value, (types.ModuleType, type)) and not callable(value):
            dtype = getattr(value, "dtype", None)
            if dtype is not None:
                try:
                    rendered = str(dtype)
                    if len(rendered) <= 40:
                        desc["dtype"] = rendered
                except Exception:
                    pass
        return desc

    def fingerprint(self, value, desc):
        base = (
            desc.get("kind"),
            desc.get("detail"),
            tuple(desc.get("shape") or ()),
            desc.get("size"),
            desc.get("dtype"),
        )
        if isinstance(value, (int, float, bool, str, bytes, bytearray, complex, type(None))):
            try:
                return base + (repr(value)[:160],)
            except Exception:
                return base
        return base

    def build_manifest(self):
        manifest = []
        for name in sorted(self.meta):
            if name not in self.namespace or not self.is_user_name(name):
                continue
            meta = self.meta[name]
            entry = {"name": name, **meta["desc"], "cell": meta["cell"], "op": meta["operation"]}
            if meta.get("stale"):
                entry["stale"] = True
            entry["persisted"] = bool(meta.get("persisted", False))
            if meta.get("reason"):
                entry["reason"] = meta["reason"]
            manifest.append(entry)
        return manifest

    def refresh_meta(self, cell, bindings, interrupted):
        current = [name for name in list(self.namespace) if self.is_user_name(name)]
        current_set = set(current)
        removed = sorted(name for name in self.meta if name not in current_set)
        for name in removed:
            self.meta.pop(name, None)
        for name in current:
            value = self.namespace[name]
            desc = self.describe(value)
            fingerprint = self.fingerprint(value, desc)
            oid = id(value)
            previous = self.meta.get(name)
            touched = name in bindings or ("*" in bindings and previous is None)
            changed = previous is None or previous["oid"] != oid or previous["fingerprint"] != fingerprint
            if touched or changed:
                operation = bindings.get(name)
                if operation is None and previous is None and bindings.get("*") == "import":
                    operation = "import"
                if operation is None:
                    operation = "mutate" if previous is not None and changed else previous["operation"] if previous else "assign"
                previous_stale = bool(previous.get("stale")) if previous else False
                stale = bool(interrupted and (touched or changed))
                if not interrupted and not (touched or changed):
                    stale = previous_stale
                meta_cell = cell if (touched or changed) or interrupted else previous["cell"]
                self.meta[name] = {
                    "desc": desc,
                    "fingerprint": fingerprint,
                    "oid": oid,
                    "cell": meta_cell,
                    "operation": operation,
                    "stale": stale,
                    "persisted": bool(previous.get("persisted")) if previous else False,
                    "reason": previous.get("reason") if previous else None,
                }
            else:
                previous["desc"] = desc
                previous["fingerprint"] = fingerprint
        return removed

    def unsafe_reason(self, value, seen=None):
        if isinstance(value, (int, float, bool, str, bytes, bytearray, complex, type(None))):
            return None
        if seen is None:
            seen = set()
        oid = id(value)
        if oid in seen:
            return None
        seen.add(oid)
        if isinstance(value, io.IOBase):
            return "live I/O handle"
        if isinstance(value, (types.GeneratorType, types.AsyncGeneratorType, types.CoroutineType)):
            return "generator or coroutine"
        if isinstance(value, LOCK_TYPES):
            return "live synchronization primitive"
        if isinstance(value, socket.socket):
            return "live socket"
        if isinstance(value, types.ModuleType):
            name = getattr(value, "__name__", "")
            if name == "__main__" or sys.modules.get(name) is not value:
                return "unregistered module"
            return None
        if isinstance(value, dict):
            for item in value.values():
                reason = self.unsafe_reason(item, seen)
                if reason:
                    return f"contains {reason}"
            return None
        if isinstance(value, (list, tuple, set, frozenset)):
            for item in value:
                reason = self.unsafe_reason(item, seen)
                if reason:
                    return f"contains {reason}"
            return None
        if not isinstance(value, (types.FunctionType, type)) and getattr(type(value), "__module__", None) == "__main__":
            attributes = getattr(value, "__dict__", None)
            if isinstance(attributes, dict):
                for item in attributes.values():
                    reason = self.unsafe_reason(item, seen)
                    if reason:
                        return f"contains {reason}"
            slots = getattr(type(value), "__slots__", None)
            if isinstance(slots, str):
                slots = (slots,)
            if isinstance(slots, (tuple, list)):
                for slot in slots:
                    if not isinstance(slot, str) or slot in ("__dict__", "__weakref__"):
                        continue
                    try:
                        item = getattr(value, slot)
                    except AttributeError:
                        continue
                    reason = self.unsafe_reason(item, seen)
                    if reason:
                        return f"contains {reason}"
            return None
        if isinstance(value, types.FunctionType):
            for cell in value.__closure__ or ():
                try:
                    inner = cell.cell_contents
                except ValueError:
                    continue
                reason = self.unsafe_reason(inner, seen)
                if reason:
                    return f"closure captures {reason}"
            for item in value.__defaults__ or ():
                reason = self.unsafe_reason(item, seen)
                if reason:
                    return f"default captures {reason}"
            for item in (value.__kwdefaults__ or {}).values():
                reason = self.unsafe_reason(item, seen)
                if reason:
                    return f"default captures {reason}"
            attributes = getattr(value, "__dict__", None)
            if isinstance(attributes, dict):
                for item in attributes.values():
                    reason = self.unsafe_reason(item, seen)
                    if reason:
                        return f"attribute contains {reason}"
        return None

    def code_names(self, code, names):
        names.update(code.co_names)
        for item in code.co_consts:
            if isinstance(item, types.CodeType):
                self.code_names(item, names)

    def referenced_names(self, value):
        names = set()
        if isinstance(value, types.FunctionType) and getattr(value, "__module__", None) == "__main__":
            self.code_names(value.__code__, names)
        elif isinstance(value, type) and getattr(value, "__module__", None) == "__main__":
            for attr in vars(value).values():
                if isinstance(attr, types.FunctionType):
                    self.code_names(attr.__code__, names)
                elif isinstance(attr, (staticmethod, classmethod)):
                    function = attr.__func__
                    if isinstance(function, types.FunctionType):
                        self.code_names(function.__code__, names)
                elif isinstance(attr, property):
                    for function in (attr.fget, attr.fset, attr.fdel):
                        if isinstance(function, types.FunctionType):
                            self.code_names(function.__code__, names)
        return names

    def propagate_blocked(self, values, blocked):
        blocked_names = set(blocked)
        changed = True
        while changed:
            changed = False
            for name, value in values.items():
                if name in blocked:
                    continue
                dependency = self.referenced_names(value) & blocked_names
                if dependency:
                    blocked[name] = f"depends on unpersisted {sorted(dependency)[0]}"
                    blocked_names.add(name)
                    changed = True

    def snapshot_key(self, snapshot):
        if snapshot is None:
            return "none"
        paths = snapshot.get("sys_path") or []
        if snapshot["mode"] == "whole":
            payload = "whole:" + snapshot["data"] + json.dumps(paths)
        else:
            payload = "names:" + json.dumps(snapshot["entries"], sort_keys=True) + json.dumps(paths)
        return hashlib.sha256(payload.encode()).hexdigest()

    def make_snapshot(self):
        names = [name for name in sorted(self.meta) if name in self.namespace and self.is_user_name(name)]
        values = {name: self.namespace[name] for name in names}
        blocked = {}
        for name, value in values.items():
            reason = self.unsafe_reason(value)
            if reason:
                blocked[name] = reason
        self.propagate_blocked(values, blocked)
        snapshot = None
        if cloudpickle is None:
            for name in values:
                blocked.setdefault(name, "cloudpickle unavailable")
        else:
            while True:
                candidates = {name: value for name, value in values.items() if name not in blocked}
                try:
                    data = cloudpickle.dumps(candidates)
                    if len(data) > MAX_SNAPSHOT_BYTES:
                        reason = f"namespace snapshot exceeds {MAX_SNAPSHOT_BYTES // (1024 * 1024)} MiB limit"
                        for name in candidates:
                            blocked.setdefault(name, reason)
                        snapshot = None
                    else:
                        snapshot = {
                            "mode": "whole",
                            "data": base64.b64encode(data).decode(),
                            "sys_path": list(sys.path),
                        }
                    break
                except Exception:
                    newly_blocked = []
                    for name, value in candidates.items():
                        try:
                            cloudpickle.dumps({name: value})
                        except Exception as exc:
                            blocked[name] = f"{type(exc).__name__}: {str(exc)[:120]}"
                            newly_blocked.append(name)
                    if newly_blocked:
                        self.propagate_blocked(values, blocked)
                        continue
                    entries = {}
                    total = 0
                    for name, value in candidates.items():
                        try:
                            data = cloudpickle.dumps({name: value})
                            entries[name] = base64.b64encode(data).decode()
                            total += len(data)
                        except Exception as exc:
                            blocked[name] = f"{type(exc).__name__}: {str(exc)[:120]}"
                    if total > MAX_SNAPSHOT_BYTES:
                        reason = f"namespace snapshot exceeds {MAX_SNAPSHOT_BYTES // (1024 * 1024)} MiB limit"
                        for name in candidates:
                            blocked.setdefault(name, reason)
                        snapshot = None
                    else:
                        snapshot = {"mode": "names", "entries": entries, "sys_path": list(sys.path)}
                    break
        for name in names:
            meta = self.meta.get(name)
            if meta is None:
                continue
            if snapshot is None:
                meta["persisted"] = False
                meta["reason"] = blocked.get(name) or "namespace snapshot unavailable"
            elif name in blocked:
                meta["persisted"] = False
                meta["reason"] = blocked[name]
            else:
                meta["persisted"] = True
                meta["reason"] = None
        key = self.snapshot_key(snapshot)
        include = key != self.last_snapshot_key
        self.last_snapshot_key = key
        return snapshot, include

    def update_state(self, cell, bindings, interrupted):
        removed = self.refresh_meta(cell, bindings, interrupted)
        snapshot, include_snapshot = self.make_snapshot()
        state = {
            "manifest": self.build_manifest(),
            "interrupted": bool(interrupted),
            "targets": sorted(name for name in bindings if name != "*"),
            "removed": removed,
        }
        if include_snapshot:
            state["snapshot"] = snapshot
        return state

    def relink_namespace(self):
        namespace = self.namespace
        namespace.setdefault("__builtins__", builtins.__dict__)
        seen = {}

        def relink(value):
            oid = id(value)
            if oid in seen:
                return seen[oid]
            if isinstance(value, types.FunctionType):
                if getattr(value, "__module__", None) != "__main__":
                    seen[oid] = value
                    return value
                old_globals = value.__globals__
                for key, item in old_globals.items():
                    if key not in namespace and not key.startswith("__") and key != "tools":
                        namespace[key] = item
                function = types.FunctionType(
                    value.__code__,
                    namespace,
                    value.__name__,
                    value.__defaults__,
                    value.__closure__,
                )
                function.__kwdefaults__ = value.__kwdefaults__
                function.__annotations__ = value.__annotations__
                function.__dict__.update(value.__dict__)
                function.__qualname__ = value.__qualname__
                function.__module__ = value.__module__
                function.__doc__ = value.__doc__
                seen[oid] = function
                return function
            if isinstance(value, type):
                seen[oid] = value
                if getattr(value, "__module__", None) != "__main__":
                    return value
                for name, attr in list(vars(value).items()):
                    if isinstance(attr, types.FunctionType):
                        setattr(value, name, relink(attr))
                    elif isinstance(attr, (staticmethod, classmethod)):
                        function = attr.__func__
                        if isinstance(function, types.FunctionType):
                            setattr(value, name, type(attr)(relink(function)))
                    elif isinstance(attr, property):
                        functions = [
                            relink(function) if isinstance(function, types.FunctionType) else function
                            for function in (attr.fget, attr.fset, attr.fdel)
                        ]
                        setattr(value, name, property(*functions, attr.__doc__))
                return value
            if isinstance(value, list):
                seen[oid] = value
                for index, item in enumerate(value):
                    value[index] = relink(item)
                return value
            if isinstance(value, dict):
                seen[oid] = value
                for key, item in list(value.items()):
                    value[key] = relink(item)
                return value
            if isinstance(value, tuple):
                result = tuple(relink(item) for item in value)
                seen[oid] = result
                return result
            if isinstance(value, set):
                seen[oid] = value
                items = [relink(item) for item in value]
                value.clear()
                value.update(items)
                return value
            if isinstance(value, frozenset):
                result = frozenset(relink(item) for item in value)
                seen[oid] = result
                return result
            seen[oid] = value
            return value

        for name in [name for name in list(namespace) if self.is_user_name(name)]:
            value = namespace[name]
            relinked = relink(value)
            if relinked is not value:
                namespace[name] = relinked

    def restore(self, payload):
        metadata = payload.get("metadata") if isinstance(payload, dict) else None
        meta_map = {}
        if isinstance(metadata, list):
            for entry in metadata:
                if isinstance(entry, dict) and isinstance(entry.get("name"), str):
                    meta_map[entry["name"]] = entry
        self.namespace = {
            "__name__": "__main__",
            "__builtins__": builtins.__dict__,
        }
        self.namespace["tools"] = self._tools()
        self.meta = {}
        errors = {}
        restored = []
        snapshot = payload.get("snapshot") if isinstance(payload, dict) else None
        if isinstance(snapshot, dict) and isinstance(snapshot.get("sys_path"), list):
            paths = [item for item in snapshot["sys_path"] if isinstance(item, str)]
            sys.path[:] = paths
        if cloudpickle is None:
            if snapshot is not None:
                errors["*"] = "cloudpickle unavailable"
        elif isinstance(snapshot, dict) and snapshot.get("mode") == "whole":
            try:
                data = base64.b64decode(snapshot.get("data", ""))
                loaded = cloudpickle.loads(data)
                if not isinstance(loaded, dict):
                    raise TypeError("snapshot root is not a dict")
                for name, value in loaded.items():
                    if isinstance(name, str) and self.is_user_name(name):
                        self.namespace[name] = value
                        restored.append(name)
            except Exception as exc:
                errors["*"] = f"{type(exc).__name__}: {str(exc)[:160]}"
        elif isinstance(snapshot, dict) and snapshot.get("mode") == "names":
            entries = snapshot.get("entries")
            if isinstance(entries, dict):
                for name, encoded in entries.items():
                    if not isinstance(name, str) or not self.is_user_name(name) or not isinstance(encoded, str):
                        continue
                    try:
                        self.namespace[name] = cloudpickle.loads(base64.b64decode(encoded))
                        restored.append(name)
                    except Exception as exc:
                        errors[name] = f"{type(exc).__name__}: {str(exc)[:160]}"
        self.relink_namespace()
        for name in [name for name in list(self.namespace) if self.is_user_name(name)]:
            value = self.namespace[name]
            desc = self.describe(value)
            old = meta_map.get(name, {})
            cell = old.get("cell") if isinstance(old.get("cell"), int) else 0
            operation = old.get("op") if isinstance(old.get("op"), str) else "restore"
            self.meta[name] = {
                "desc": desc,
                "fingerprint": self.fingerprint(value, desc),
                "oid": id(value),
                "cell": cell,
                "operation": operation,
                "stale": bool(old.get("stale", False)),
                "persisted": True,
                "reason": None,
            }
        self.last_snapshot_key = None
        return {
            "restored": sorted(name for name in restored if name in self.meta),
            "errors": errors,
            "manifest": self.build_manifest(),
        }

    async def handle_execute(self, request):
        rid = request["id"]
        cell = request.get("cell")
        if not isinstance(cell, int):
            self.cell_counter += 1
            cell = self.cell_counter
        else:
            self.cell_counter = max(self.cell_counter, cell)
        filename = "<cell-%d>" % cell
        bindings = {}
        try:
            codes, has_trailing, bindings = self.compile_cell(request["code"], filename)
        except BaseException as exc:
            self.send(self.error_event(rid, exc))
            state = self.update_state(cell, {}, False)
            self.send({"event": "done", "id": rid, "status": "error", "state": state})
            return
        self.send({"event": "cell_start", "id": rid, "targets": sorted(name for name in bindings if name != "*")})
        status = "ok"
        interrupted = False
        value = None
        result_text = None
        error = None
        try:
            task = self.loop.create_task(self.run_codes(codes))
            self.active_task = task
            self.active_id = rid
            self.interrupted = False
            value = await task
            if has_trailing and value is not None:
                try:
                    self.namespace["_"] = value
                    bindings["_"] = "result"
                    result_text = repr(value)
                except BaseException as exc:
                    status = "error"
                    error = self.error_event(rid, exc)
            if result_text is not None:
                self.send({"event": "result", "id": rid, "text": result_text})
            if error is not None:
                self.send(error)
        except asyncio.CancelledError as exc:
            interrupted = self.interrupted
            if self.interrupted:
                self.send(
                    {
                        "event": "error",
                        "id": rid,
                        "ename": "KeyboardInterrupt",
                        "evalue": "",
                        "traceback": ["KeyboardInterrupt\n"],
                    }
                )
            else:
                self.send(self.error_event(rid, exc))
            status = "error"
        except BaseException as exc:
            interrupted = self.interrupted
            self.send(self.error_event(rid, exc))
            status = "error"
        finally:
            self.active_task = None
            self.active_id = None
            self.interrupted = False
            for stream in (sys.stdout, sys.stderr):
                try:
                    stream.flush()
                except Exception:
                    pass
        state = self.update_state(cell, bindings, interrupted)
        self.send({"event": "done", "id": rid, "status": status, "state": state})

    async def serve(self):
        while True:
            request = await self.queue.get()
            kind = request.get("type")
            if kind == "execute":
                await self.handle_execute(request)
            elif kind == "restore":
                rid = request.get("id")
                report = self.restore(request.get("restore") or {})
                self.send({"event": "restore_result", "id": rid, "report": report})
            elif kind == "shutdown":
                rid = request.get("id")
                if isinstance(rid, str):
                    self.send({"event": "done", "id": rid, "status": "ok"})
                return

    def read_requests(self):
        for raw in sys.stdin.buffer:
            if not raw.strip():
                continue
            try:
                request = json.loads(raw)
            except Exception as exc:
                self.send({"event": "error", "id": None, "ename": "ProtocolError", "evalue": str(exc), "traceback": []})
                continue
            kind = request.get("type")
            if kind == "interrupt":
                self.request_interrupt(request.get("id"))
            elif kind == "host_reply":
                rid = request.get("id")
                future = self.pending.get(rid)
                if future is not None and not future.done() and self.loop is not None:
                    self.loop.call_soon_threadsafe(future.set_result, request.get("data") or {})
            elif self.loop is not None:
                self.loop.call_soon_threadsafe(self.queue.put_nowait, request)
        if self.loop is not None:
            self.loop.call_soon_threadsafe(self.queue.put_nowait, {"type": "shutdown"})

    def main(self):
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)
        self.queue = asyncio.Queue()
        sys.stdout = StreamWriter(self, "stdout", sys.stdout)
        sys.stderr = StreamWriter(self, "stderr", sys.stderr)
        signal.signal(signal.SIGINT, self.handle_sigint)
        self.serve_task = self.loop.create_task(self.serve())
        threading.Thread(target=self.read_requests, daemon=True).start()
        self.send({"event": "ready", "protocol": 1, "python": sys.version.split()[0]})
        try:
            while not self.serve_task.done():
                try:
                    self.loop.run_until_complete(self.serve_task)
                except KeyboardInterrupt:
                    continue
        finally:
            self.loop.close()


if __name__ == "__main__":
    Runtime().main()
