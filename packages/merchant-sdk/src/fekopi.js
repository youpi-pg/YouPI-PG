import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Export checkout script path and helper
export const FEKOPI_CHECKOUT_SCRIPT_PATH = path.join(__dirname, '..', '..', '..', 'apps', 'checkout-portal', 'src', 'sdk', 'fekopi.js');
export const YOUPI_CHECKOUT_SCRIPT_PATH = FEKOPI_CHECKOUT_SCRIPT_PATH;
