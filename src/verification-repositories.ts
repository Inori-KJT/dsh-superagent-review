/** Missing selection preserves verification for configured sources. An explicit empty selection starts no runs. */
export function verificationAllowed(selected: readonly string[] | undefined, repository: string | undefined) {
  return selected === undefined || selected.some(name => name.toLowerCase() === repository?.toLowerCase())
}

export function sourceRepositories(config?: Record<string, unknown>): string[] {
  const names = Array.isArray(config?.repositories) && config.repositories.length ? config.repositories : [config?.repository]
  const unique = new Map<string, string>()
  for (const name of names) {
    if (typeof name === 'string' && name && !unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name)
  }
  return [...unique.values()]
}
