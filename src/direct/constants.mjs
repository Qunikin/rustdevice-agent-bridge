// Direct-listener constants shared by auth, HTTP proxy, WebSocket relay and server startup.
export const COOKIE = 'rustdevice_dsh_direct';
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_PORT = 21123;
export const MAX_BODY = 32 * 1024 * 1024;
export const MAX_WS_MESSAGE = 8 * 1024 * 1024;
export const MAX_SOCKET_BUFFER = 16 * 1024 * 1024;
export const MAX_HOSTS = 8;
export const MIN_TOKEN_LENGTH = 16;
export const MAX_TOKEN_LENGTH = 256;
export const OPEN_TIMEOUT_MS = 10000;
export const REQUEST_TIMEOUT_MS = 30000;
export const HOST_INVALID = /[\s/\\?#@\[\]\x00-\x1f\x7f]/;
export const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::']);
