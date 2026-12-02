const { Duplex } = require('node:stream');
const tar = require('./dist/commonjs/server/index.min.js');

exports.extract = function extract(options, files) {
    if (options.file || options.input) {
        return tar.extract(options, files);
    }

    return Duplex.from(async source => {
        // tar can stop at the archive end marker before the stream ends.
        // Keep the iterator open to drain padding and finish upstream checksums.
        const input = {
            [Symbol.asyncIterator]: () => ({ next: () => source.next() }),
        };
        await tar.extract({ ...options, input }, files);
        for await (const _ of source) {
            // Discard the remaining bytes.
        }
    });
};
