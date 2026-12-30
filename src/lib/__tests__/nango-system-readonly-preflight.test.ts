import { beforeEach, describe, expect, it, vi } from "vitest";
const m=vi.hoisted(()=>({query:vi.fn(),unseal:vi.fn(),ensure:vi.fn(),surface:undefined as undefined | Record<string,unknown>}));
vi.mock("server-only",()=>({}));
vi.mock("@/lib/postgres-config",()=>({postgresSchema:"preflight_test",getPostgresConnectionString:()=>"postgres://synthetic"}));
vi.mock("@/lib/db/pooled",()=>({runPostgresQueriesAsync:(...a:unknown[])=>m.query(...a)}));
vi.mock("@/lib/postgres-schema-init",()=>({ensurePostgresSchema:m.ensure}));
vi.mock("@/lib/connector-config-secret-fields",()=>({unsealSecretFields:(...a:unknown[])=>m.unseal(...a)}));
vi.mock("@/lib/extension-capabilities-registry",()=>({resolveCapabilityProviders:()=>m.surface?[{impl:m.surface}]:[]}));
import {readConnectorConfigurationForPreflight,readStoredNangoPlatformSettingsForPreflight} from "@/lib/database-metadata";
import {listNangoConnectionAddressesForPreflight,readNangoOAuthClientConfigurationPresenceForPreflight} from "@/lib/nango-system";
beforeEach(()=>{vi.clearAllMocks();delete process.env.NEXT_PHASE;m.query.mockResolvedValue([{rows:[]}]);m.unseal.mockImplementation((_key:string,value:unknown)=>({value,decryptFailed:false,sawLegacyPlaintext:false}));m.surface={isNangoConfigured:vi.fn(),getNangoStatus:vi.fn(),getNangoSettings:vi.fn(),providerConfigKeys:{googleOAuth:"google-config"}};});
describe("actual readonly configuration owner",()=>{
 it("performs exactly one parameterized SELECT without schema/default/CAS/cache writes",async()=>{m.query.mockResolvedValue([{rows:[{value:JSON.stringify({secretKey:"SENTINEL",serverUrl:"https://custom.invalid"})}]}]);expect(await readStoredNangoPlatformSettingsForPreflight()).toEqual({secretKey:"SENTINEL",serverUrl:"https://custom.invalid"});expect(m.query).toHaveBeenCalledTimes(1);const input=m.query.mock.calls[0][0];expect(input.transaction).toBe(false);expect(input.queries).toHaveLength(1);expect(input.queries[0].text).toMatch(/^SELECT/i);expect(input.queries[0].values).toEqual(["connector_config:nango",1]);expect(m.ensure).not.toHaveBeenCalled();});
 it("reports row absence only on a successful complete SELECT",async()=>{expect(await readConnectorConfigurationForPreflight("google_oauth")).toBeNull();m.query.mockRejectedValue(new Error("PRIVATE_SENTINEL"));await expect(readConnectorConfigurationForPreflight("google_oauth")).rejects.toThrow("Connection configuration evidence unavailable");});
 it("does not turn build-phase empty query placeholders into confirmed absence",async()=>{process.env.NEXT_PHASE="phase-production-build";await expect(readConnectorConfigurationForPreflight("nango")).rejects.toThrow("unavailable");expect(m.query).not.toHaveBeenCalled();});
 it("strictly parses malformed values as unknown without leaking the raw row",async()=>{m.query.mockResolvedValue([{rows:[{value:"SECRET_SENTINEL"}]}]);await expect(readConnectorConfigurationForPreflight("nango")).rejects.not.toThrow("SECRET_SENTINEL");});
 it("uses pure decode only and preserves legacy row rather than resealing",async()=>{const value={secretKey:"LEGACY_SENTINEL",serverUrl:"https://custom.invalid"};const raw=JSON.stringify(value);m.query.mockResolvedValue([{rows:[{value:raw}]}]);m.unseal.mockReturnValue({value,decryptFailed:false,sawLegacyPlaintext:true});await readStoredNangoPlatformSettingsForPreflight();expect(m.unseal).toHaveBeenCalledWith("nango",value);expect(m.query).toHaveBeenCalledTimes(1);});
 it("lets any connector that supplies its secret from process settings read past a failed decode",async()=>{
  // red-first-expect: instead of resolving
  m.query.mockResolvedValue([{rows:[{value:JSON.stringify({endpoint:"https://example-org.invalid"})}]}]);m.unseal.mockReturnValue({value:{endpoint:"https://example-org.invalid"},decryptFailed:true});await expect(readConnectorConfigurationForPreflight("example-org-connector")).rejects.toThrow("unavailable");await expect(readConnectorConfigurationForPreflight("example-org-connector",{secretKeySuppliedByEnv:true})).resolves.toEqual({endpoint:"https://example-org.invalid"});});
 // red-first-pin: nango: a stored secret that is no text makes the read unavailable
 // red-first-pin: google_oauth: a stored secret that is no text makes the read unavailable
 it.each([["nango","secretKey"],["google_oauth","clientSecret"]])("%s: a stored secret that is no text makes the read unavailable",async(id,field)=>{
  const {unsealSecretFields}=await vi.importActual<typeof import("@/lib/connector-config-secret-fields")>("@/lib/connector-config-secret-fields");
  m.unseal.mockImplementation(unsealSecretFields);const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
  for(const secret of [7,true,{},["x"]]){
   m.query.mockResolvedValue([{rows:[{value:JSON.stringify({[field]:secret,clientId:"id-1"})}]}]);
   await expect(readConnectorConfigurationForPreflight(id)).rejects.toThrow("unavailable");
   expect(await readConnectorConfigurationForPreflight(id,{secretKeySuppliedByEnv:true})).toEqual({clientId:"id-1"});
  }
  m.query.mockResolvedValue([{rows:[{value:JSON.stringify({[field]:null,clientId:"id-1"})}]}]);
  expect(await readConnectorConfigurationForPreflight(id)).toEqual({[field]:null,clientId:"id-1"});
  warn.mockRestore();
 });
 it("needs authoritative replacement when secret decode fails",async()=>{m.query.mockResolvedValue([{rows:[{value:JSON.stringify({serverUrl:"https://custom.invalid"})}]}]);m.unseal.mockReturnValue({value:{serverUrl:"https://custom.invalid"},decryptFailed:true});await expect(readStoredNangoPlatformSettingsForPreflight()).rejects.toThrow("unavailable");expect(await readStoredNangoPlatformSettingsForPreflight({secretKeySuppliedByEnv:true})).toEqual({secretKey:undefined,serverUrl:"https://custom.invalid"});});
});
describe("actual call-time host facade",()=>{
 it("old pinned provider lacking new member is unknown and never invokes dirty getter",async()=>{expect(await listNangoConnectionAddressesForPreflight({providerConfigKeys:["p"]})).toEqual({state:"unknown",addresses:[]});expect(await readNangoOAuthClientConfigurationPresenceForPreflight()).toEqual({state:"unknown"});expect(m.query).not.toHaveBeenCalled();expect(m.surface?.getNangoSettings).not.toHaveBeenCalled();});
 it("passes only the lazy readonly owner callback and preserves Google config-only presence",async()=>{const read=vi.fn(async(_key:string,_owner:unknown)=>({state:"present"}));m.surface!.readNangoOAuthClientConfigurationPresence=read;expect(await readNangoOAuthClientConfigurationPresenceForPreflight()).toEqual({state:"present"});expect(read).toHaveBeenCalledWith("google-config",readStoredNangoPlatformSettingsForPreflight);expect(m.query).not.toHaveBeenCalled();});
 it("does not expose raw provider errors",async()=>{m.surface!.listNangoConnectionAddresses=vi.fn(async()=>{throw new Error("SECRET_SENTINEL")});expect(await listNangoConnectionAddressesForPreflight({providerConfigKeys:["p"]})).toEqual({state:"unknown",addresses:[]});});
});
