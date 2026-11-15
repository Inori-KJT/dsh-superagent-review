# Worktable image queries

Worker Sessions expose `images_list` to read the same shared registry as
`tokens-worktable/projects/images/index.html`. It is available independently of
the pipeline verification switch; the main Session delegates requests to a worker.

The tool uses the dsh web base URL and dedicated dsh-auth-gate username/password
already configured in the management panel's pipeline web API account. Unlike
pipeline execution's in-process service, image queries currently require that
web account even when the plugins share a process. Password-mode login, cached
sessions and a single 401 re-login reuse the pipeline HTTP transport. Registry
credentials are taken from the image page's shared server settings and only
sent to the existing private-network proxy. They are never included in tool
results. Configure the registry on the image page before querying it.

```text
images_list({})
images_list({"cursor":"team/model","limit":100})
images_list({"repository":"team/model","limit":100})
```

Without `repository`, the response is:

```json
{"registry":"127.0.0.1:5000","repositories":[{"name":"team/model","description":"Model image","updatedBy":"lihaifeng","updatedAt":123}],"next_cursor":null}
```

With `repository`, the response is:

```json
{"registry":"127.0.0.1:5000","repository":"team/model","tags":[{"tag":"latest","reference":"127.0.0.1:5000/team/model:latest"}],"next_cursor":null}
```

`limit` is 1–1000, default 100. When `next_cursor` is non-null, pass it as
`cursor` with the same repository to read the next page. Repository descriptions
come from the worktable's team annotations, with optional editor/time metadata.
Tags are the registry's current values; no image pull, modification or pipeline
run is performed. Catalog or tag errors are surfaced as errors, never as an
empty success. Registry response bodies are not echoed in error messages.

This support covers repository/description browsing and tag/image-reference
queries. It does not modify descriptions, registry settings, tags or manifests,
rename repositories, clean layers, or submit remote cache jobs through images_list. Those operations
on the image page are not available through this tool.

## Push images

`images_push({"source":"local-build:v1","repository":"team/model","tag":"v1"})`
uses Docker on the **Superagent host**, not an SSH host or the browser. The image
must already exist there. Set `pull:true` to pull a public source before pushing.
The shared registry host and credentials come from the image page settings via
the configured web API account. Explicit repository and tag are required; an
existing target tag can be overwritten, so obtain user authorization first.

The tool waits for completion and returns
`{"pushed":true,"reference":"127.0.0.1:5000/team/model:v1","source":"local-build:v1"}`
only after Docker push exits successfully. Pull, login, tag or push failures throw
an error with the failed step and exit code. Raw Docker output is omitted to keep
credentials out of tool responses. Cancellation or `timeout_seconds` (1–86400,
default 10800) kills the active Docker CLI. Layers already uploaded may remain.

Each call uses a private temporary Docker configuration, removed on success,
failure or cancellation. Passwords go over stdin; existing Docker login settings
are untouched. Private source login is not supported. Local source and target
tags remain after pushing. Docker must be installed and accessible to the service
user; configure HTTP registries in the Docker daemon's insecure-registries rather
than bypassing TLS verification in the tool. This does not invoke the image
page's registry_cache.sh or change its browser-local task history.
