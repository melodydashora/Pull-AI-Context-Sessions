/// <reference types="vite/client" />

/** The standalone build stores the vault on this browser and needs no API server. */
export const browserOnly = import.meta.env.MODE === "browser-vault";
