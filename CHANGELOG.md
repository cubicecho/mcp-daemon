## [0.4.1](https://github.com/cubicecho/mcp-daemon/compare/v0.4.0...v0.4.1) (2026-12-07)


### Bug Fixes

* take a --key that starts with a dash ([844fe9c](https://github.com/cubicecho/mcp-daemon/commit/844fe9cdb0072ff93fb3b52ff68c25c0937af1a1))

# [0.4.0](https://github.com/cubicecho/mcp-daemon/compare/v0.3.0...v0.4.0) (2026-12-06)


### Bug Fixes

* close the store when a second SIGTERM comes ([4abe709](https://github.com/cubicecho/mcp-daemon/commit/4abe7097febd9a362de8cadf5d7127caf4faaad8))
* follow the app's mcpPath and daemonHost, and its settings with --url ([c0dd488](https://github.com/cubicecho/mcp-daemon/commit/c0dd488b40a5fcaaa892419c6f47724f5b331b31))
* give a store one state dir whatever XDG_STATE_HOME says ([841442f](https://github.com/cubicecho/mcp-daemon/commit/841442fc43167a1201b131d56dc48fe30f62d1d4))
* keep a late start from undoing daemon stop ([f3d4633](https://github.com/cubicecho/mcp-daemon/commit/f3d4633bb90b26c1ee408a4e32f46af90608c46f))
* keep two starts from both taking a crashed owner's lock ([886fd58](https://github.com/cubicecho/mcp-daemon/commit/886fd58de98b5a0699ec5ddf71ff06bf453bc536))
* never take a process for the daemon by its pid alone ([19352e0](https://github.com/cubicecho/mcp-daemon/commit/19352e01f68ffe559c7b7b2c3d0a457eb97a8aa7))
* pass a flag value with a leading dash on to the daemon ([0a34ed3](https://github.com/cubicecho/mcp-daemon/commit/0a34ed34817c9ef568f1ce99bb9bec6026b8c2d9))
* reach a server that listens on an IPv6 address ([3433ff6](https://github.com/cubicecho/mcp-daemon/commit/3433ff62f2f01ae571d6ef32a2eceb726d8a14f1))
* refuse a --port that is not a port ([7e92952](https://github.com/cubicecho/mcp-daemon/commit/7e929523a2b3e1ebe1b8fbe036368fabdc3d6300))
* replace a daemon only with a newer one ([2cb2df4](https://github.com/cubicecho/mcp-daemon/commit/2cb2df49396c87231115932599469a353c091bae)), closes [#3](https://github.com/cubicecho/mcp-daemon/issues/3)


### BREAKING CHANGES

* defaultStateDir always gives a dir under ~/.local/state, and
no longer takes an environment. Stop a daemon of an earlier version that runs
under XDG_STATE_HOME before upgrading.
* the lock and the state file have another format. Stop a
running 0.1.x daemon before upgrading: its lock is not recognised.

# [0.3.0](https://github.com/cubicecho/mcp-daemon/compare/v0.2.0...v0.3.0) (2026-12-06)


### Features

* ship agent docs in the package ([9b8bfa8](https://github.com/cubicecho/mcp-daemon/commit/9b8bfa8b1081f858a9bb1b217c004e8568b7efb4))

# [0.2.0](https://github.com/cubicecho/mcp-daemon/compare/v0.1.1...v0.2.0) (2026-12-04)


### Features

* bridge both MCP protocol eras on SDK v2 ([b10bd34](https://github.com/cubicecho/mcp-daemon/commit/b10bd3479810371951b0e2f06f7f758d4b48ccc6))


### BREAKING CHANGES

* the MCP SDK peer is now @modelcontextprotocol/client and
@modelcontextprotocol/server ^2.4 instead of @modelcontextprotocol/sdk.

## [0.1.1](https://github.com/cubicecho/mcp-daemon/compare/v0.1.0...v0.1.1) (2026-11-30)


### Bug Fixes

* keep sessions going when the daemon goes away ([6872b72](https://github.com/cubicecho/mcp-daemon/commit/6872b7243b93a1bc522e895af312d745a5e2cb7c))
