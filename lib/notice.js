const NETWORK_FAILURE_PATTERNS = [
  {
    name: 'dns',
    pattern: /\b(?:ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED)\b|getaddrinfo|Name or service not known|Temporary failure in name resolution|Could not resolve host|remote name could not be resolved|no such host is known|nodename nor servname provided/i,
  },
  {
    name: 'unreachable',
    pattern: /\b(?:ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED)\b|Network is unreachable|No route to host|ERR_INTERNET_DISCONNECTED/i,
  },
  {
    name: 'refused',
    pattern: /\b(?:ECONNREFUSED|ECONNRESET)\b|Connection refused|Connection reset by peer|The remote server returned an error: \(5\d\d\)/i,
  },
  {
    name: 'timeout',
    pattern: /\bETIMEDOUT\b|Connection timed out|The operation has timed out|Operation timed out|ConnectTimeout|ReadTimeout|timed out after \d+|timeout of \d+ms exceeded/i,
  },
  {
    name: 'connection-failed',
    pattern: /Failed to establish a new connection|Max retries exceeded|NewConnectionError|ProxyError|Unable to connect to the remote server|A connection attempt failed because the connected party did not properly respond|Failed to connect|Connection to .* failed|getaddrinfo failed|Recv failure|Send failure/i,
  },
  {
    name: 'fetch-failed',
    pattern: /\bERR_CONNECTION_(?:CLOSED|TIMED_OUT|REFUSED|RESET)\b|net::ERR_|fetch failed|NetworkError when attempting to fetch resource|Load failed/i,
  },
]

/**
 * Return the name of the first network-failure signature found in tool output,
 * or null when the text does not look like a connectivity failure.
 */
export function detectNetworkFailure(text) {
  const content = String(text ?? '')
  if (content === '') return null
  for (const entry of NETWORK_FAILURE_PATTERNS) {
    if (entry.pattern.test(content)) return { name: entry.name }
  }
  return null
}

export function networkFailureNotice(name) {
  return [
    '[offline-transfer notice] The previous tool result looks like a network failure' + (name ? ` (${name})` : '') + '.',
    'If this failure blocked a resource the task needs (a Python package, executable, library, or other download), do not keep retrying the network.',
    'Call `offline_transfer` with action "request" to record the exact Python requirements or direct HTTP(S) URLs, then tell the user where the generated request bundle is.',
    'If no online resource is needed for this failure, continue the task normally and ignore this notice.',
  ].join(' ')
}

export { NETWORK_FAILURE_PATTERNS }
