const path = require('node:path');
const fs = require('node:fs');
const headers = path.resolve(path.dirname(process.execPath), '../include/node');
fs.accessSync(path.join(headers, 'node_api.h'));
console.log(headers);
