import { connectHost } from '@openchamber/sdk';

// The sandboxed panel must route service traffic through the OpenChamber host.
// It cannot open loopback sockets or access the local service directly.
window.openchamber = connectHost();
