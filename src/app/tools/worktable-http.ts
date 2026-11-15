/** Authenticated worktable HTTP transport, shared by pipeline and image tools. */
interface StatusError extends Error { status?: number; code?: string; conflicts?: unknown }

/** Password-login transport with cached bearer sessions and one 401 re-login. */
export class WorktableWebApi {
  private token: { value: string; at: number } | undefined
  constructor(readonly baseUrl: string, readonly username: string, private readonly password: () => string) {}
  private base(): string { return this.baseUrl.replace(/\/+$/, '') }

  private async login(): Promise<string> {
    const cached = this.token
    if (cached) return cached.value
    const form = new URLSearchParams({ username: this.username, password: this.password() })
    let response: Response
    try {
      response = await fetch(this.base() + '/auth/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      })
    } catch (error) {
      throw new Error(`Worktable web API at ${this.baseUrl} is unreachable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const setCookie = response.headers.get('set-cookie')
    const value = setCookie ? /^[^=]+=([^;]*)/.exec(setCookie.trim())?.[1] : undefined
    if (!value) {
      if (response.status === 200) throw new Error('Worktable web API login did not issue a session (TOTP-challenged deployments are not supported by worktable tools).')
      throw new Error(`Worktable web API login failed: HTTP ${response.status} (check pipeline.auth in the management panel).`)
    }
    this.token = { value, at: Date.now() }
    return value
  }

  protected async request(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
    const token = await this.login()
    const headers = { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` }
    const response = await fetch(this.base() + path, { ...init, headers })
    if (response.status === 401 && !retried) {
      this.token = undefined
      return this.request(path, init, true)
    }
    return response
  }

  protected async json(response: Response, what: string): Promise<any> {
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      let parsed: any
      try { parsed = JSON.parse(body) } catch { parsed = undefined }
      const error: StatusError = new Error(`${what} failed: HTTP ${response.status}${parsed && parsed.message ? ` — ${parsed.message}` : ''}`)
      error.status = response.status
      error.code = parsed && typeof parsed.error === 'string' ? parsed.error : undefined
      if (parsed && Array.isArray(parsed.conflicts)) error.conflicts = parsed.conflicts
      throw error
    }
    return response.status === 204 ? undefined : response.json()
  }

}
