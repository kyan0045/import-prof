import { greet } from "fast-esm";
import { heavyResult } from "heavy-esm";
import heavyCjs from "heavy-cjs";
import * as barrel from "@scoped/barrel-pkg";
import cjsReqEsm from "cjs-req-esm";

if (!greet || !heavyResult || !heavyCjs || !barrel.m01 || !cjsReqEsm) {
  throw new Error("Unexpected fixture state");
}
