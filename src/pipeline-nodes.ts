/** The first node is also a safe single target for worktables predating alternativeEnvironmentIds. */
export function verificationNodeTargets(nodes: readonly string[]) {
  const [first, ...alternatives] = new Set(nodes)
  return first ? { environmentIds: [first], ...(alternatives.length ? { alternativeEnvironmentIds: alternatives } : {}) } : {}
}
