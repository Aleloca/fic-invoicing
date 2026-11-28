import { AppStoreError } from "../appstore/client";
import { ApiError } from "../errors";
import { FicHttpError } from "../fic/client";

/** Runs an upstream call, turning Fatture in Cloud / App Store Connect failures into readable ApiErrors. */
export async function wrapUpstream<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof FicHttpError || error instanceof AppStoreError) {
      throw new ApiError(502, "fic_error", error.message);
    }
    throw error;
  }
}
