'use strict';
// lazy node tenant entry for themes (one-box wave 2c): themes'
// router is ESM and resolves its catalogue relative to
// process.cwd() (the shim chdir'd to the themes dir). the lazy
// host serializes tenant calls, so chdir around the handler is
// safe; restored after. ESM module graph stays in node's loader
// cache after idle eviction (handler ref dropped; named in
// tenant-hosts README) — it is small and stateless.
const path = require('path');
const { pathToFileURL } = require('url');

let handlerPromise = null;
module.exports = async (req, res) => {
  if (!handlerPromise) {
    handlerPromise = import(
      pathToFileURL(path.join(__dirname, 'api', 'router.js')).href
    ).then((m) => m.default);
  }
  const handler = await handlerPromise;
  const cwd = process.cwd();
  process.chdir(__dirname);
  try {
    return await handler(req, res);
  } finally {
    process.chdir(cwd);
  }
};
