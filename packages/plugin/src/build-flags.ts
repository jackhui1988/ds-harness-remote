/**
 * Build flags for this fork.
 *
 * The Windows laptop runs this plugin as a Remote *client* only: it connects to
 * a Host on another machine and never exposes itself to the relay. `role: client`
 * in the profile config was not enough, because the plugin still constructed and
 * started its Host runtime (host identity, host control connection, host
 * authorization) and the Host's stale relay credential then blocked device
 * discovery with "The local Host authorization is no longer valid".
 *
 * Setting this to true makes the artifact physically client-only:
 * - no HostPluginRuntime is constructed or started;
 * - the resolved role is forced to `client` (hostControl disabled);
 * - host-only control endpoints answer METHOD_NOT_ALLOWED and the UI's
 *   host sections stay hidden because `hostAuthorizationAvailable` is false.
 *
 * A Host build (Linux) must leave this false.
 */
export const CLIENT_ONLY_BUILD = false
