// Prepack for the `contextbill` forwarding package: copies the price table from the
// source package and pins the dependency to the main package's version.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fwd = path.join(repo, 'release', 'contextbill-forwarder');
const main = JSON.parse(readFileSync(path.join(repo, 'packages', 'switchyard', 'package.json'), 'utf8'));
copyFileSync(path.join(repo, 'packages', 'contextbill', 'prices.json'), path.join(fwd, 'prices.json'));
const pkgPath = path.join(fwd, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
pkg.version = process.env.FORWARDER_VERSION ?? main.version;
pkg.dependencies['@switchyardhq/switchyard'] = main.version;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
