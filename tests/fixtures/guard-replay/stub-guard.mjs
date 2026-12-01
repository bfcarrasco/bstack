export function decide(input) {
  return /checkout|merge/.test(input.tool_input?.command ?? '') ? `Refused: ${input.agent_type ?? 'main'} may not switch branches in ${input.cwd}. Use a worktree.` : null;
}
