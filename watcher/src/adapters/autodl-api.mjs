import { fail } from '../errors.mjs';
import { DISABLED_BY_P0_POLICY } from '../config.mjs';

export const MACHINE_LIST = 'api/v1/user/machine/list';
export const REGION_LIST = 'api/v1/region/list';
export const CREATE_PATH = /^\/create(?:\/[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_-]{4,64}\/\d{1,2}\/payg)?\/?$/;

const disabled = () => fail(DISABLED_BY_P0_POLICY, DISABLED_BY_P0_POLICY, { status: 403 });

export async function pageApiRequest() { disabled(); }
export const apiFailure = disabled;
export const regionSigns = disabled;
export const machineQuery = disabled;
export const hostRoute = disabled;
export const regionSignMap = disabled;
export const machinePage = disabled;
export const hostFromMachine = disabled;
export const compareHosts = disabled;
