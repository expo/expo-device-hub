/**
 * The exact messages a lost connection to the Simulator server rejects with
 * (see `execWsRequest` and the control socket). A host reply never uses them.
 */
export const TRANSPORT_ERRORS: readonly string[] = [
  "exec-ws timeout",
  "exec-ws error",
  "exec-ws closed",
];
