const { Duplex } = require('node:stream');
const tar = require('./dist/commonjs/index.min.js');

async function extractIterator(options, files, source) {
    // tar can stop at the archive end marker before the stream ends.
    // Do not forward iterator.return() at that marker: the pipeline still
    // needs to drain padding and validate the upstream checksum/transport.
    const input = {
        [Symbol.asyncIterator]: () => ({ next: () => source.next() }),
    };
    try {
        await tar.extract({ ...options, input }, files);
        while (!(await source.next()).done) {
            // Discard the remaining bytes, unless the source reports an error.
        }
    } catch (error) {
        // On failure, ask the source to close, without waiting forever on an
        // uncooperative iterator or hiding the extraction/transport error.
        try { void Promise.resolve(source.return?.()).catch(() => {}); } catch { /* preserve original error */ }
        throw error;
    }
}

exports.extract = function extract(options, files) {
    if (options.file) return tar.extract(options, files);
    if (options.input) {
        // Repomix 1.20 passes the async pipeline iterator directly. Other
        // input forms retain the native API and its validation.
        if (typeof options.input[Symbol.asyncIterator] === 'function') {
            return extractIterator(options, files, options.input[Symbol.asyncIterator]());
        }
        return tar.extract(options, files);
    }
    // node-gyp still uses the legacy writable stream form.
    return Duplex.from(source => extractIterator(options, files, source));
};
