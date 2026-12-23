import {
  connect
} from "./chunk-2TU6NXV6.js";
import "./chunk-7AO7RVWO.js";
import "./chunk-ATMVYMVU.js";

// src/react.ts
import { useEffect, useState, useSyncExternalStore } from "react";
function useAppSdk(options) {
  const [sdk, setSdk] = useState(null);
  const [initial] = useState(options);
  useEffect(() => {
    let current = null;
    let live = true;
    connect(initial).then(
      (connected) => {
        if (live) {
          current = connected;
          setSdk(connected);
        } else connected.destroy();
      },
      () => void 0
    );
    return () => {
      live = false;
      current?.destroy();
    };
  }, [initial]);
  return sdk;
}
var noop = () => () => void 0;
function useFieldValue(sdk) {
  const value = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.value", onChange) : noop,
    () => sdk?.field?.value() ?? null
  );
  const setValue = async (next) => {
    if (!sdk?.field) throw new Error("Not a field location");
    await sdk.field.setValue(next);
  };
  return [value, setValue];
}
function useFieldState(sdk) {
  const errors = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.errors", onChange) : noop,
    () => sdk?.field?.errors() ?? EMPTY
  );
  const disabled = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.disabled", onChange) : noop,
    () => sdk?.field?.disabled() ?? false
  );
  return { errors, disabled };
}
var EMPTY = [];
var NO_DATA = {};
function useEntryData(sdk) {
  return useSyncExternalStore(
    sdk?.entry ? (onChange) => sdk.on("entry.data", onChange) : noop,
    () => sdk?.entry?.data() ?? NO_DATA
  );
}
function useConfig(sdk) {
  return sdk?.config ?? NO_DATA;
}
function useTheme(sdk) {
  return useSyncExternalStore(
    sdk ? (onChange) => sdk.on("theme", onChange) : noop,
    () => sdk?.theme() ?? "light"
  );
}
function useLocale(sdk) {
  return useSyncExternalStore(
    sdk ? (onChange) => sdk.on("locale", onChange) : noop,
    () => sdk?.locale() ?? null
  );
}
function useAutoResize(sdk) {
  useEffect(() => sdk?.autoResize(), [sdk]);
}
export {
  useAppSdk,
  useAutoResize,
  useConfig,
  useEntryData,
  useFieldState,
  useFieldValue,
  useLocale,
  useTheme
};
