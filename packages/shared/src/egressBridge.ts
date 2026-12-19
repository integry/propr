export const EGRESS_CONTAINER_SOCKET_DIR = '/run/propr-egress';
export const EGRESS_CONTAINER_PROXY_PORT = 3128;
export const SOCKET_NAME = 'proxy.sock';
/**
 * Starts the in-container TCP-to-socket bridge before the wrapper runs. Its
 * output is discarded so it can never mix with the agent's JSON stdout. If the
 * socket is missing (the worker's socket directory is not shared with the
 * Docker host), say so: the run then has no network at all.
 */
export const EGRESS_BRIDGE_PRELUDE = `
if [ -S "${EGRESS_CONTAINER_SOCKET_DIR}/${SOCKET_NAME}" ]; then
    node -e 'const net=require("net");net.createServer(c=>{const u=net.connect("${EGRESS_CONTAINER_SOCKET_DIR}/${SOCKET_NAME}");c.on("error",()=>u.destroy());u.on("error",()=>c.destroy());c.pipe(u);u.pipe(c)}).listen(${EGRESS_CONTAINER_PROXY_PORT},"127.0.0.1")' </dev/null >/dev/null 2>&1 &
    for _propr_egress_wait in $(seq 1 100); do
        (exec 3<>/dev/tcp/127.0.0.1/${EGRESS_CONTAINER_PROXY_PORT}) 2>/dev/null && break
        sleep 0.05
    done
    unset _propr_egress_wait
else
    echo "ProPR restricted network: egress proxy socket ${EGRESS_CONTAINER_SOCKET_DIR}/${SOCKET_NAME} is missing; set PROPR_EGRESS_SOCKET_DIR and HOST_PROPR_EGRESS_SOCKET_DIR to a directory shared with the Docker host" >&2
fi
`.trim();

