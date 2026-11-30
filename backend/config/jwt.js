const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const jwtSecret = process.env.JWT_SECRET || 'VOLNXTSOLUTIONS';

module.exports = jwtSecret;