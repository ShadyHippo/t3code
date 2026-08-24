/**
 * MakiAdapter — shape type for the Maki provider adapter.
 *
 * The driver model ({@link ../Drivers/MakiDriver}) bundles one adapter per
 * instance as a captured closure, so this module only retains the shape
 * interface as a naming anchor for the driver bundle.
 *
 * @module MakiAdapter
 */
import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "./ProviderAdapter.ts";

/**
 * MakiAdapterShape — per-instance Maki adapter contract.
 */
export interface MakiAdapterShape extends ProviderAdapterShape<ProviderAdapterError> {}
