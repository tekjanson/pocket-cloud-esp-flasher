"use strict";

const { loadShared } = require("./shared-loader");
const { ensureSelfSignedCert: ensureCert } = loadShared("app-kit");

function ensureSelfSignedCert(opts = {}) {
  return ensureCert({
    hostname: "esp-flasher.local",
    ...opts,
  });
}

module.exports = {
  ensureSelfSignedCert,
};
