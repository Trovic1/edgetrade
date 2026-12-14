// Every /api/* request is routed here (see vercel.json).
const { handle } = require('../lib/core');
module.exports = (req, res) => handle(req, res);
module.exports.config = { maxDuration: 60 };
