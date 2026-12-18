"use strict";
var AqueductWalletConnect = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // Aqueduct Platform/packages/aqueduct-wallet-connect/src/index.ts
  var index_exports = {};
  __export(index_exports, {
    ensureWalletApi: () => ensureWalletApi,
    fetchWalletConnectConfig: () => fetchWalletConnectConfig,
    getWalletApi: () => getWalletApi,
    isUserWalletRejection: () => isUserWalletRejection,
    loadWalletScript: () => loadWalletScript,
    resetWalletApiGate: () => resetWalletApiGate
  });
  var DEFAULT_SCRIPT_ID = "aqueduct-wallet-api-script";
  var inFlight = null;
  function normalizeNetwork(raw, fallback = "testnet") {
    return String(raw || "").toLowerCase() === "mainnet" ? "mainnet" : fallback;
  }
  function resolveConnectUrl(connectConfigUrl) {
    const url = typeof connectConfigUrl === "function" ? connectConfigUrl() : connectConfigUrl;
    if (!url || typeof url !== "string") {
      throw new Error("connectConfigUrl is required (I1: GET /api/estuary/connect)");
    }
    return url;
  }
  async function fetchWalletConnectConfig(connectConfigUrl) {
    const response = await fetch(connectConfigUrl);
    if (!response.ok) {
      throw new Error(`Wallet connect config failed: ${response.status} ${response.statusText}`);
    }
    const config = await response.json();
    if (config.success === false) {
      throw new Error("Wallet connect config returned success: false");
    }
    const walletModuleUrl = String(config.walletModuleUrl || "").trim();
    if (!walletModuleUrl) {
      throw new Error("Wallet connect config missing walletModuleUrl");
    }
    return {
      network: normalizeNetwork(config.network),
      rpcUrl: typeof config.rpcUrl === "string" ? config.rpcUrl : void 0,
      walletModuleUrl,
      storageKey: typeof config.storageKey === "string" ? config.storageKey : void 0,
      success: true
    };
  }
  function loadWalletScript(walletModuleUrl, scriptId = DEFAULT_SCRIPT_ID) {
    return new Promise((resolve, reject) => {
      if (typeof document === "undefined") {
        reject(new Error("document unavailable"));
        return;
      }
      if (window.WalletAPI) {
        resolve();
        return;
      }
      const existing = document.getElementById(scriptId) || document.querySelector(
        `script[src="${walletModuleUrl}"], script[src*="wallet-api"]`
      );
      if (existing) {
        if (window.WalletAPI) {
          resolve();
          return;
        }
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener(
          "error",
          () => reject(new Error(`Failed to load wallet module from ${walletModuleUrl}`)),
          { once: true }
        );
        setTimeout(() => {
          if (window.WalletAPI) resolve();
        }, 0);
        return;
      }
      const script = document.createElement("script");
      script.id = scriptId;
      script.src = walletModuleUrl;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(
        new Error(
          `Failed to load wallet module from ${walletModuleUrl}. Rebuild with npm run build:wallet if using local public/wallet-api.umd.cjs.`
        )
      );
      document.head.appendChild(script);
    });
  }
  function getWalletApi() {
    if (typeof window === "undefined") return null;
    return window.walletAPIInstance ?? null;
  }
  function isUserWalletRejection(error) {
    if (error == null) return false;
    const name = error instanceof Error ? error.name || error.constructor?.name || "" : typeof error === "object" && error && "name" in error ? String(error.name || "") : "";
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack || "" : "";
    const blob = `${name} ${message} ${stack}`.toLowerCase();
    return name === "TRPCClientError" || blob.includes("trpcclienterror") || blob.includes("user rejected") || blob.includes("user cancelled") || blob.includes("user denied") || blob.includes("rejected") && (blob.includes("request") || blob.includes("user")) || blob.includes("dapp.connect") || blob.includes("query") && blob.includes("dapp");
  }
  async function initializeFromGlobal(cfg) {
    const WalletAPI = window.WalletAPI;
    if (!WalletAPI || typeof WalletAPI.initialize !== "function") {
      throw new Error(
        "WalletAPI not found after script load. Open the walletModuleUrl in a browser \u2014 if that fails, rebuild wallet-module."
      );
    }
    const api = await WalletAPI.initialize({
      network: cfg.network,
      storageKey: cfg.storageKey,
      containerId: cfg.containerId,
      ...cfg.rpcUrl ? { rpcUrl: cfg.rpcUrl } : {}
    });
    if (!api) {
      throw new Error("WalletAPI.initialize returned empty");
    }
    window.walletAPIInstance = api;
    return api;
  }
  async function ensureWalletApi(options) {
    const reuseGlobal = options.reuseGlobal !== false;
    if (reuseGlobal && typeof window !== "undefined" && window.walletAPIInstance) {
      return window.walletAPIInstance;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const fallbackNetwork = options.fallbackNetwork ?? "testnet";
      let cfg;
      try {
        cfg = await fetchWalletConnectConfig(resolveConnectUrl(options.connectConfigUrl));
      } catch (e) {
        if (!options.fallbackWalletModuleUrl) throw e;
        cfg = {
          network: fallbackNetwork,
          walletModuleUrl: options.fallbackWalletModuleUrl,
          storageKey: options.fallbackStorageKey
        };
      }
      await loadWalletScript(cfg.walletModuleUrl, options.scriptId ?? DEFAULT_SCRIPT_ID);
      if (!window.WalletAPI) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return initializeFromGlobal({
        network: cfg.network || fallbackNetwork,
        storageKey: options.storageKey ?? cfg.storageKey ?? options.fallbackStorageKey,
        containerId: options.containerId,
        rpcUrl: cfg.rpcUrl
      });
    })().catch((err) => {
      inFlight = null;
      throw err;
    });
    return inFlight;
  }
  function resetWalletApiGate() {
    inFlight = null;
  }
  return __toCommonJS(index_exports);
})();
