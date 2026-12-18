/** Real queue fixtures only exercise an explicitly isolated loopback Redis. */
export function automaticCiFixtureRedisPort(): string | undefined {
    const override = process.env.PROPR_TEST_AUTO_CI_REDIS_PORT;
    if (override) return override;
    if (process.env.PROPR_REQUIRE_REDIS_INTEGRATION !== '1') return undefined;
    if (process.env.NODE_ENV !== 'test' || process.env.REDIS_HOST !== '127.0.0.1'
        || !process.env.REDIS_PORT || !process.env.REDIS_CONTAINER_NAME) {
        throw new Error('The CI batching fixture requires the isolated Redis started by ci-redis.sh');
    }
    return process.env.REDIS_PORT;
}
