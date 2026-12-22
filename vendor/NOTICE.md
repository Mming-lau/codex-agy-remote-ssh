# Bundled dependencies

The following unmodified packages are bundled under `vendor/node_modules` so the plugin can start without a network install:

| Package | Version | License | Source |
| --- | --- | --- | --- |
| ssh2 | 1.16.0 | MIT | https://github.com/mscdex/ssh2 |
| asn1 | 0.2.6 | MIT | https://github.com/joyent/node-asn1 |
| bcrypt-pbkdf | 1.0.2 | BSD-3-Clause | https://github.com/joyent/node-bcrypt-pbkdf |
| safer-buffer | 2.1.2 | MIT | https://github.com/ChALkeR/safer-buffer |
| tweetnacl | 0.14.5 | Unlicense | https://tweetnacl.cr.yp.to/ |
| iconv-lite | 0.7.3 | MIT | https://github.com/pillarjs/iconv-lite |

Each package directory contains its original README and license files where provided. Optional native acceleration packages (`cpu-features`, `nan`) are intentionally not bundled.

## Offline terminal assets

The workbench UI bundles these unmodified xterm.js browser assets under `vendor/xterm` and inlines them into the MCP App resource at runtime:

| Asset | License | Source |
| --- | --- | --- |
| `xterm.js`, `xterm.css` | MIT | https://github.com/xtermjs/xterm.js |
| `addon-fit.js` | MIT | https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit |
| `addon-unicode11.js` | MIT | https://github.com/xtermjs/xterm.js/tree/master/addons/addon-unicode11 |

The corresponding upstream license texts are retained as `LICENSE.xterm`, `LICENSE.addon-fit`, and `LICENSE.addon-unicode11`.

## Offline syntax highlighting assets

The workbench UI bundles unmodified browser assets from the official
`@highlightjs/cdn-assets` **11.11.1** package under `vendor/highlight.js` and
inlines them into the MCP App resource at runtime:

| Asset | License | Source |
| --- | --- | --- |
| `highlight.min.js` | BSD-3-Clause | https://github.com/highlightjs/highlight.js |
| `languages/verilog.min.js` | BSD-3-Clause | https://github.com/highlightjs/highlight.js |

The upstream BSD-3-Clause license, package metadata, and README are retained
alongside the assets. The Verilog grammar is loaded explicitly for Verilog and
SystemVerilog previews; the plugin does not enable automatic language detection
for untrusted remote text.
