/// <reference types="vite/client" />

/** The public build keeps the vault in this browser and uses a stateless Worker for link capture. */
export const browserOnly = import.meta.env.MODE === "browser-vault";
