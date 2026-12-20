# TODO

Pending changes, roughly in no particular order.

- **Config wizard — warn about Proxy (orange cloud) and SSH**: At the "Enable Proxy (orange cloud)" step, show a warning that enabling the proxy may cause problems connecting via SSH (Cloudflare's proxy does not forward arbitrary TCP services like SSH in the usual setup, so SSH to a proxied hostname / through the proxied IP can break or behave unexpectedly).
