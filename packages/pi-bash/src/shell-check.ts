type ShellName = "bash" | "nu" | "powershell";

export interface ShellChecker {
  check(command: string): string | undefined;
}

export type ShellCheckers = ReadonlyMap<ShellName, ShellChecker>;

export function checkShellCommand(checkers: ShellCheckers, shell: ShellName, command: string): string | undefined {
  return checkers.get(shell)?.check(command);
}
