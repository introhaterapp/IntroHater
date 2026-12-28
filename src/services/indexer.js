// The background indexer is not part of the public build. When a
// private implementation is present in the app's boxonly/ directory,
// it is loaded under this module's own path (so its relative
// requires resolve as if it lived here) and re-exported. Otherwise
// the entry points below are inert no-ops and the admin state
// endpoints report an empty state.

let impl = null;
try {
    const fs = require('fs');
    const path = require('path');
    const Module = require('module');
    const implFile = path.join(__dirname, '..', '..', 'boxonly', 'indexer.js');
    if (fs.existsSync(implFile)) {
        const m = new Module(__filename, module);
        m.filename = __filename;
        m.paths = Module._nodeModulePaths(__dirname);
        m._compile(fs.readFileSync(implFile, 'utf8'), __filename);
        impl = m.exports;
    }
} catch { impl = null; }

if (impl) {
    module.exports = impl;
} else {
    const emptyState = async () => ({ enabled: false, running: false });
    const unavailable = async () => { throw new Error('Indexer is not included in this build'); };
    module.exports = {
        start() { },
        stop() { },
        getIntroLookupState: emptyState,
        getMediaLookupState: emptyState,
        getDumpImportState: emptyState,
        triggerIntroLookupIndex: unavailable,
        triggerMediaLookupIndex: unavailable,
        triggerDumpImport: unavailable,
        resetIntroLookupState: unavailable,
        resetMediaLookupState: unavailable,
    };
    module.exports.mapDumpSegment = () => null;
    module.exports.createDumpObjectParser = () => { throw new Error('Indexer is not included in this build'); };
    module.exports.isDuplicateSegment = () => false;
    module.exports.fetchDumpGeneratedAt = async () => null;
    module.exports.resolveDumpUrl = () => null;
}
