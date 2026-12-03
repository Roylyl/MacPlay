export function audioLevel(value:unknown,fallback:number):number {
 const n=Number(value);return Number.isFinite(n)?Math.max(0,Math.min(1,n)):fallback
}
/** Called only after a CarPlay RECORD session ends, never on authentication failure. */
export function disconnectedAfterSession(videoReady:boolean,stopping:boolean,fps:number):boolean {
 return !stopping && (videoReady || ![90,120].includes(fps))
}
import { isIPv6 } from 'node:net'


type WiredHelperEvent =
 | {type:'wired-stage'; stage:string}
 | {type:'wired-closed'; request:number}
 | {type:'wired-listen'; request:number; interface:string; address:string; usbUdid:string; elapsedMs:number}

export function parseWiredHelperEvent(line:string): WiredHelperEvent|undefined {
 if (!line.startsWith('{')) return
 let raw: unknown
 try { raw=JSON.parse(line) } catch { return }
 if (!raw || typeof raw!=='object') return
 const value=raw as Record<string,unknown>
 if (value.type==='wired-stage' && typeof value.stage==='string') return {type:value.type,stage:value.stage}

 const request=value.request
 if (typeof request!=='number' || !Number.isSafeInteger(request) || request<=0) return
 if (value.type==='wired-closed') return {type:value.type,request}
 if (value.type==='wired-listen' && typeof value.interface==='string' && /^en\d+$/.test(value.interface) &&
     typeof value.address==='string' && /^fe[89ab][\da-f]:/i.test(value.address) && !value.address.includes('%') && isIPv6(value.address) &&
     typeof value.usbUdid==='string' && /^[\da-f-]+$/i.test(value.usbUdid) &&
     typeof value.elapsedMs==='number' && Number.isSafeInteger(value.elapsedMs) && value.elapsedMs>=0) {
  return {type:value.type,request,interface:value.interface,address:value.address,usbUdid:value.usbUdid,elapsedMs:value.elapsedMs}
 }
}
