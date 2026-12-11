import { FleetError } from "../../shared/types.js";
import { gcpName, isRegion, regionOf, seg, zoneOf } from "./http.js";

/**
 * Provider ids. Names are unique only per zone (instances), per region
 * (addresses) or per project (images, firewall rules), while the register
 * takes a `providerId` to be unique in an account, so a zonal or regional
 * resource's id carries its scope:
 * - a server: `<zone>/<name>` (settled, contract item 18), the zone every
 *   instance call needs, `firewalls.attach`/`detach` included;
 * - a reserved IP: `<region>/<name>`;
 * - a firewall: its rule group's selector network tag;
 * - an image: its name.
 */

/** `<scope>/<name>` split, each part checked, or `VALIDATION`. */
function scoped(id: string, what: string): [string, string] {
  const parts = id.split("/");
  if (parts.length !== 2) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(id.slice(0, 80))} is not a GCP ${what} id`,
    );
  }
  return [parts[0] as string, parts[1] as string];
}

/** A resource's own name, checked as a name and as a path segment. */
export function nameOf(name: string): string {
  return seg(gcpName(seg(name, "name")), "name");
}

/** A server id: `<zone>/<name>`. */
export function serverId(zone: string, name: string): string {
  return `${zone}/${name}`;
}

/** A server id's zone and name, or `VALIDATION`. */
export function parseServerId(id: string): { zone: string; name: string } {
  const [zone, name] = scoped(id, "server (<zone>/<name>)");
  return { zone: zoneOf(zone), name: nameOf(name) };
}

/** A reserved IP id: `<region>/<name>`. */
export function addressId(region: string, name: string): string {
  return `${region}/${name}`;
}

/** A reserved IP id's region and name, or `VALIDATION`. */
export function parseAddressId(id: string): { region: string; name: string } {
  const [region, name] = scoped(id, "reserved IP (<region>/<name>)");
  if (!isRegion(region)) regionOf(region);
  if (!isRegion(region)) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(region.slice(0, 64))} is not a GCP region`,
    );
  }
  return { region, name: nameOf(name) };
}
