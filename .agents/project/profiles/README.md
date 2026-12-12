# 项目画像

本目录存放当前宿主项目的自定义画像（`<id>.json`）。引擎内置画像在 `.agents/profiles/`，
项目画像按 `id` 覆盖同名内置画像。

Dockmaster 母仓本身用 `node` 内置画像即可；这里保留目录是为了让 `agent-init init`
在新宿主中有一处明确的落点，并保证 `engine-manifest.project.config` 的路径在干净检出后仍然存在。
