import { Discovery } from './discovery'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import os from 'node:os'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { CpStack } from './protocol/cpStack'
import { loadOrCreateIdentity, accessoryDeviceId } from './protocol/identity'
import { CpHelperSock } from './CpHelperSock'
import { dataDir } from './storage'
import { addon, setVideoCallback, setVideoRecoveryCallbacks, pollVideoReady, showVideoWindow } from './media'
import { displayConfig } from './display'
import { FrameRateFallback, VideoWaitDeadline } from './frameRateFallback'
import { acceptsPhone } from './phoneSelection'
import { audioLevel, disconnectedAfterSession, parseWiredHelperEvent } from './runtimeControls'
import { validateWirelessNetwork } from './networkConfig'
import { createWorkerPeripheral } from './workerPeripheral'
import { readReceiverPassword } from './receiverPassword'

const resources=process.env.MACPLAY_RESOURCES!
const settings=JSON.parse(fs.readFileSync(process.env.MACPLAY_SETTINGS_PATH || path.join(dataDir,'settings.json'),'utf8'))
if (settings.wireless && process.env.MACPLAY_PASSWORD_STDIN === '1') {
 try {settings.password=readReceiverPassword()}
 catch {process.stdout.write(JSON.stringify({disconnected:true,reason:'Wi-Fi密码传输失败'})+'\n');process.exit(2)}
}
const attempt=process.env.MACPLAY_ATTEMPT||'unknown',began=Date.now()
const diagnostic=(stage:string,detail:unknown='')=>console.log(JSON.stringify({attempt,elapsedMs:Date.now()-began,stage,detail}))
const log=(status:string,detail:string='')=>{diagnostic(status,detail);process.stdout.write(JSON.stringify({status,detail})+'\n')}
const networkCheck=validateWirelessNetwork(settings,os.networkInterfaces())
if (!networkCheck.ok) {
 diagnostic('network-validation',{code:networkCheck.code})
 log('网络连接配置无效',networkCheck.message)
 process.stdout.write(JSON.stringify({disconnected:true,reason:networkCheck.message})+'\n')
 process.exit(2)
}
diagnostic('network-validation',{interface:networkCheck.interface,families:networkCheck.families,receiverFamily:networkCheck.receiver?.family,alternate:!!networkCheck.receiver?.alternateHost})
let discovery:Discovery|undefined
let handoffStarted=false, handoffConfirmed=false, stopping=false
let fallbackPending=false
let controlReached=false
const emit = (message:object) => process.stdout.write(JSON.stringify(message)+'\n')
const receiverState = (state:'waiting'|'connected'|'recovering') => emit({type:'receiver-state',state})
const networkDeadline = new VideoWaitDeadline(45000, () => {
 if(stopping || sessionReady)return
 const reason=controlReached?'iPhone已回连，CarPlay会话未建立':'iPhone网络连接超时'
 diagnostic('handoff-summary',discovery?.summary())
 disconnect(reason)
})
let disconnectReason='连接已断开'
const videoDeadline=new VideoWaitDeadline(settings.fps>=90?25000:45000,()=>{
 if(!videoReady&&!stopping)disconnect('CarPlay视频连接超时')
})
const armDeadline=()=>{if(!videoReady&&!fallbackPending)videoDeadline.arm()}
function disconnect(reason:string) {
 if(fallbackPending)return
 disconnectReason=reason
 log(reason)
 emit({disconnected:true,reason})
 shutdown()
}

const usb=(usbStatus:string,usbError:string='')=>process.stdout.write(JSON.stringify({usbStatus,usbError})+'\n')
diagnostic('starting',{wireless:settings.wireless,interface:settings.wifiInterface,channel:settings.channel,width:settings.width,height:settings.height,fps:settings.fps})
const identity=loadOrCreateIdentity()
const icons=[256,512].map(size=>({widthPixels:size,heightPixels:size,data:fs.readFileSync(path.join(resources,'icons',`macplay-${size}.png`))}))
const helperControl=new CpHelperSock()
const config={deviceName:'MacPlay',deviceId:accessoryDeviceId(identity.pubRaw),btMac:settings.bluetoothMAC||'02:4d:50:00:00:02',sourceVersion:'950.7.1',hevc:process.env.MACPLAY_VIDEO_CODEC!=='h264',h264:true,main:displayConfig(settings),port:17000,entertainmentSampleRate:48000 as const,disableAudioOutput:!settings.audioEnabled,audioVolume:(type:number)=>type===2 ? settings.callVolume??1 : type===3 ? settings.volume??1 : 1,audioDevice:()=>settings.outputDevice||undefined,audioInputDevice:()=>settings.inputDevice||undefined,mfi:helperControl,oemLabel:'MacPlay',icons,rightHandDrive:false}
const sessions=new Set<CpStack>()
const connectionTimers=new Map<net.Socket, ReturnType<typeof setTimeout>>()
let candidate: CpStack|undefined
let peripheralEpoch=0
const peripheral = createWorkerPeripheral(message => {
 emit(message)
 if ('type' in message && message.type==='peripheral-state') {
  const state=message as {ready:boolean;workerEpoch:number;selectOwner?:{source:string;pressId:string}}
  peripheralEpoch=state.workerEpoch
  addon.macplaySetPeripheralState?.(state.ready,state.workerEpoch,state.selectOwner?.source==='video' ? Number(state.selectOwner.pressId)||0 : 0)
 } else if ('type' in message && message.type==='peripheral-result') {
  const result=message as {source:string;action:string;status:string;workerEpoch:number;steps:number;pressId?:string;down?:boolean}
  if(result.source==='video' && result.action==='rotate' && result.status==='written' && result.workerEpoch===peripheralEpoch) {
   emit({type:'knob-wheel-motion',workerEpoch:peripheralEpoch,steps:result.steps})
  }
  if(result.source==='video' && result.action==='press' && result.down && result.status!=='written' && result.pressId) {
   addon.macplayRejectVideoPress?.(Number(result.pressId),result.workerEpoch)
  }
 }
})
let wiredBinding: {request:number;host:string;usbUdid:string;armed:boolean}|undefined
let discoveryStartup: ReturnType<typeof setTimeout>|undefined
let active: CpStack|undefined
let wiredReady=false
let videoReady=false
let sessionReady=false
let phoneInfo: {name:string;deviceId:string}|undefined
const frameRateGuard=new FrameRateFallback(settings.fps,fps=>{
 if(videoReady)return
 requestVideoFallback({fallbackFps:String(fps),status:`${settings.fps}fps协商未启动视频，改用${fps}fps重连`,detail:"将自动降低帧率请求并重新连接。"})
})
function requestVideoFallback(event:object) {
 if(stopping||fallbackPending)return
 fallbackPending=true
 frameRateGuard.cancel()
 networkDeadline.cancel()
 videoDeadline.cancel()
 emit(event)
}
setVideoRecoveryCallbacks(()=>active?.forceMainKeyframe(),(reason,failedDecoder)=>{
 if(stopping||fallbackPending)return
 diagnostic('video-recovery-failed',{reason,videoReady,failedDecoder})
 if(failedDecoder==='h265'&&config.hevc){
  diagnostic('video-codec-fallback',{from:'h265',to:'h264',fps:settings.fps})
  requestVideoFallback({fallbackCodec:'h264'})
  return
 }
 if(!videoReady && frameRateGuard.failed())return
 disconnectReason=reason;log(reason)
 process.stdout.write(JSON.stringify({disconnected:true,reason})+'\n');shutdown()
})
addon.macplaySelectDisplayOptions(settings.displayID||0)
addon.macplaySetWindowLanguage(process.env.MACPLAY_LANGUAGE||'system')
function simulationSettings(value:any) {
 addon.macplaySetSimulationSettings?.(value.enabled!==false,value.reverseVertical===true,value.reverseHorizontal===true,value.backEnabled!==false)
}
simulationSettings(settings.simulation ?? {})
// Ordinary fitted windows do not depend on panel pixels; the native API still requires finite numbers.
const windowPanelWidth=Number.isFinite(settings.screenPixelWidth)&&settings.screenPixelWidth>0?settings.screenPixelWidth:config.main.widthPixels
const windowPanelHeight=Number.isFinite(settings.screenPixelHeight)&&settings.screenPixelHeight>0?settings.screenPixelHeight:config.main.heightPixels
addon.macplayConfigureWindowOptions(config.main.widthPixels,config.main.heightPixels,windowPanelWidth,windowPanelHeight,settings.resolution==='native',settings.strictPixels===true)
setVideoCallback(()=>{
 frameRateGuard.videoStarted()
 networkDeadline.cancel()
 videoDeadline.cancel()
 const firstVideo=!videoReady
 videoReady=true
 receiverState('connected')
 if(firstVideo) {
  emit({showCarPlay:true})
  diagnostic('first-video-visible',{usb:!settings.wireless})
  if(phoneInfo?.deviceId)emit({connectedPhone:phoneInfo.deviceId,phoneName:phoneInfo.name,connectedUSB:wiredBinding?.usbUdid||''})
 }
 log('CarPlay已连接')
 if(wiredReady)usb('已接收CarPlay视频，画面窗口已打开')
},settings.width/settings.height,()=> {
 if (!videoReady || stopping)return
 receiverState('recovering')
 log('正在恢复CarPlay画面')
 peripheral.releaseSource('video')
})
const authDir=path.join(dataDir,'authentication')
if (!fs.existsSync(path.join(authDir,'identity.pk8')) || !fs.existsSync(path.join(authDir,'certificate.p7b'))) {
 log('缺少认证文件','请在关于页面打开认证目录，放入有使用权限的配套文件。');process.exit(2)
}
const helperEnv:NodeJS.ProcessEnv={...process.env,MACPLAY_AUTH_DIR:authDir,MACPLAY_RECEIVER_HOST:networkCheck.receiver?.host||'',MACPLAY_RECEIVER_ALTERNATE_HOST:networkCheck.receiver?.alternateHost||'',MACPLAY_WIFI_SSID:settings.ssid||'',MACPLAY_EXTERNAL_DISCOVERY:'1',LIVI_CP_NAME:'MacPlay',MACPLAY_SERIAL:'MACPLAY-'+identity.pairingId.toUpperCase(),LIVI_CP_DEVICE_ID:config.deviceId,LIVI_CP_AP_MAC:settings.wireless ? settings.accessPointMAC||'' : '',LIVI_CP_BT_MAC:config.btMac,LIVI_CP_PK:identity.pkHex,LIVI_CP_PI:identity.pairingId,LIVI_CP_AIRPLAY_PORT:'17000',LIVI_CP_WIRELESS:settings.wireless?'1':'0',LIVI_WIFI_IFACE:settings.wifiInterface||'en0',MACPLAY_TARGET_BT:settings.targetBluetooth||'',MACPLAY_TARGET_USB:settings.targetUSB||'',LIVI_CHANNEL:String(settings.channel||36)}
delete helperEnv.LIVI_PASSPHRASE
helperEnv.MACPLAY_PASSWORD_STDIN=settings.wireless?'1':'0'
const helper=spawn(path.join(resources,'driver/livi-helperd'),[],{env:helperEnv,stdio:['pipe','pipe','pipe']})
const discoveryIdentity={deviceId:config.deviceId,pk:identity.pkHex,pi:identity.pairingId,btMac:config.btMac}

function onWiredEvent(line:string):boolean {
 if(settings.wireless)return false
 const event=parseWiredHelperEvent(line)
 if(!event)return false
 if (event.type==='wired-stage') {
  const stages:Record<string,string> = {
   'waiting-device':'等待USB连接', enumeration:'等待macOS识别iPhone',
   trust:'等待iPhone解锁并确认信任', service:'正在重新打开USB CarPlay服务',
   network:'等待CarPlay专用USB网卡', 'network-timeout':'CarPlay专用USB网卡未就绪',
   listener:'USB接收监听未就绪'
  }
  const stage=Object.hasOwn(stages,event.stage) ? stages[event.stage] : undefined
  if(stage){usb(stage);log(stage)}
  diagnostic('wired-stage',{stage:event.stage})
 } else if (event.type==='wired-listen' && !wiredBinding) {
  const address=(os.networkInterfaces()[event.interface]||[]).find(item=>
   item.family==='IPv6' && item.address.split('%')[0]===event.address)
  if (!address) {disconnect('CarPlay专用USB网卡未就绪');return true}
  const binding={request:event.request,host:event.address+'%'+event.interface,usbUdid:event.usbUdid,armed:false}
  wiredBinding=binding
  diagnostic('wired-network-ready',{interface:event.interface,elapsedMs:event.elapsedMs})
  server.listen({host:binding.host,port:config.port,ipv6Only:true},()=>{
   if(stopping || wiredBinding!==binding)return
   const ready = () => {
    if(!discoveryStartup || wiredBinding!==binding || stopping)return
    clearTimeout(discoveryStartup);discoveryStartup=undefined
    binding.armed=true
    helper.stdin?.write('wired-ready '+binding.request+'\n')
   }
   discoveryStartup=setTimeout(ready,1500)
   discovery=new Discovery(event.interface,discoveryIdentity,settings.targetBluetooth||'',
    ()=>handoffStarted&&!handoffConfirmed&&!stopping,s=>diagnostic('usb-discovery',s),{},
    {address:event.address,ready})
   usb('USB接收端已就绪')
  })
 } else if (event.type==='wired-closed' && event.request===wiredBinding?.request) {
  disconnect('iPhone已拔出')
 }
 return true
}

for(const stream of [helper.stdout,helper.stderr]) readline.createInterface({input:stream!}).on('line',line=>{
 if(stopping || onWiredEvent(line))return
 console.error(line)
 if(settings.wireless && handoffConfirmed && line.includes('[cp-sock] listening on'))helperControl.networkConnected().catch(e=>diagnostic('network-handoff-cancel-error',String(e)))
 if(!videoReady && !sessionReady && !controlReached) {
  if(line.includes('Bluetooth SDP timed out')) log('蓝牙握手未完成','请在iPhone蓝牙页面与Mac完成配对，并确认两端配对码。')
  else if(line.includes('Bluetooth RFCOMM timed out')) log('蓝牙重连超时','正在刷新iPhone服务信息，请保持iPhone蓝牙开启。')
  else if(line.includes('MFi auth succeeded')) log('配件认证已通过')
  else if(settings.wireless && /failed|unavailable|error|refused|needs the shared/i.test(line))log('连接需要检查',line)
 }
 if(line.includes('CarPlayStartSession alternate address') && !handoffConfirmed) {
  discovery?.announce()
  diagnostic('network-handoff-alternate',{family:'IPv6'})
 }
 if(line.includes('CarPlayStartSession sent') && !handoffStarted) {
  handoffStarted=true
  if (!handoffConfirmed)discovery?.announce()
  if(!sessionReady){
   diagnostic('network-handoff-started')
   networkDeadline.arm()
   if(settings.wireless)frameRateGuard.negotiationStarted()
   if(!controlReached)log('已发送连接参数','等待iPhone连接接收端')
   if(!settings.wireless && !controlReached)usb('已发送CarPlay连接参数')
  }
 }
 if(!settings.wireless && !controlReached) {
  if(line.includes('usbmuxd carkit up')) {wiredReady=true;usb('USB通信已建立，正在识别配件')}
  if(line.includes('wired: identification accepted')) usb('iPhone已接受配件识别')
  if(line.includes('wired: MFi auth succeeded')) usb('配件认证已通过，正在建立CarPlay会话')
 }
})
helper.stdin?.on('error',error=>{if(!stopping)diagnostic('helper-input-error',error.message)})
if(settings.wireless)helper.stdin?.end(JSON.stringify(settings.password)+'\n')
helper.on('error',e=>{if(!stopping){diagnostic('helper-start-error',e.message);disconnect('连接后端启动失败')}})
helper.on('exit',code=>{if(!stopping){diagnostic('helper-exit',{code});disconnect('连接后端已退出')}})

const server=net.createServer(socket=>{
 const wired=!settings.wireless
 if(stopping || connectionTimers.size>=8 || (wired && !wiredBinding?.armed)) {socket.destroy();return}
 const negotiationTimer=setTimeout(()=>socket.destroy(),30000)
 negotiationTimer.unref()
 connectionTimers.set(socket,negotiationTimer)
 controlReached=true
 diagnostic('control-connected',{family:socket.remoteFamily})
 if(!videoReady&&!sessionReady)log('收到连接请求')
 const stack=new CpStack(config)
 stack.networkHost=wiredBinding?.host
 sessions.add(stack)
 let info: {name:string;deviceId:string}|undefined
 stack.deviceFilter=id=>acceptsPhone(settings.targetBluetooth,id,!!(candidate && candidate!==stack || active && active!==stack))
 stack.on('device-info',(value:{name:string;deviceId:string})=>{
  if(stopping||socket.destroyed||candidate&&candidate!==stack||active&&active!==stack){stack.stop();return}
  candidate=stack
  info=value
 })
 stack.setVideoActive(true)
 stack.setAudioActive(settings.audioEnabled)
 stack.on('session-active',()=>{
  if(stopping || socket.destroyed || !stack.hasVerifiedSession || candidate && candidate!==stack || active && active!==stack) {
   stack.stop()
   return
  }
  clearTimeout(negotiationTimer)
  if(active===stack)return
  active=stack
  phoneInfo=info
  peripheral.select(stack)
  for(const other of sessions)if(other!==stack)other.stop()
  handoffConfirmed=true
  discovery?.networkConnected()
  networkDeadline.cancel()
  if(settings.wireless)helperControl.networkConnected().catch(e=>diagnostic('network-handoff-cancel-error',String(e)))
  sessionReady=true
  frameRateGuard.negotiationStarted()
  armDeadline()
  stack.setStreamVolume(3,settings.volume??1,0)
  stack.setStreamVolume(2,settings.callVolume??1,0)
  if(!videoReady)log('CarPlay会话已建立','等待视频流')
  if(wired)usb('CarPlay会话已建立，等待视频流')
 })
 stack.on('disconnect-reason',(reason:string)=>{if(active===stack)disconnectReason=reason})
 stack.on('session-ended',()=>{
  if(active!==stack || stopping || fallbackPending)return
  const hadVideo=videoReady
  peripheral.select()
  active=undefined
  phoneInfo=undefined
  sessionReady=false
  videoReady=false
  if(!hadVideo && frameRateGuard.failed())return
  if(wired)usb('CarPlay会话已断开')
  if(disconnectedAfterSession(hadVideo,stopping,settings.fps))disconnect(disconnectReason)
 })
 stack.on('connection-closed',()=>{
  clearTimeout(negotiationTimer)
  connectionTimers.delete(socket)
  sessions.delete(stack)
  if(candidate===stack)candidate=undefined
  if(!handoffConfirmed && !stopping)discovery?.announce()
 })
 stack.on('host-ui-requested',()=>{if(active===stack){emit({showMain:true});diagnostic('show-main')}})
 stack.on('error',(e:Error)=>{diagnostic('session-error',e.message);if(!videoReady && candidate===stack)log('会话错误',e.message)})
 stack.attachSocket(socket)
})
server.on('error',e=>{if(!stopping){diagnostic('listener-error',e.message);disconnect('接收服务启动失败')}})
receiverState('waiting')
if(settings.wireless) {
 server.listen({port:config.port,host:'::',ipv6Only:false},()=>{
  discovery=new Discovery(settings.wifiInterface||'en0',discoveryIdentity,settings.targetBluetooth||'',
   ()=>handoffStarted&&!handoffConfirmed&&!stopping,s=>diagnostic('network-discovery',s))
  log('等待iPhone连接')
 })
} else log('等待iPhone连接')

let mediaTicks=0,lastCounts=[0,0]
const mediaStats=setInterval(()=>{
 const counts:number[]=addon.mediaActivity();mediaTicks++
 if(counts[0]>0 && lastCounts[0]===0)diagnostic('first-video-packet')
 if(counts[1]>0 && lastCounts[1]===0)diagnostic('first-audio-packet')
 if(mediaTicks%2===0){const streams=JSON.parse(addon.audioStatistics());process.stdout.write(JSON.stringify({type:'audioStatistics',streams})+'\n');if(mediaTicks%30===0){diagnostic('media-statistics',{videoPackets:counts[0],audioPackets:counts[1]});diagnostic('audio-statistics',streams)}}
 lastCounts=counts
},1000)
let videoActionSequence=0
const pump=setInterval(()=>{
 try {
  pollVideoReady(sessionReady&&!fallbackPending)
  const events:number[]=addon.macplayPumpEvents()
  for(let i=0;i<events.length;i+=3)active?.sendTouches([{x:events[i],y:events[i+1],down:events[i+2]===1,id:0}])
  const simulation:number[]=addon.macplayTakePeripheralEvents?.() || []
  for(let index=0;index+3<simulation.length;index+=4){
   const [kind,value,id,workerEpoch]=simulation.slice(index,index+4)
   if(kind===4){if(workerEpoch===peripheralEpoch)peripheral.releaseSource('video',id?String(id):undefined);continue}
   if(kind!==1 && kind!==2 && kind!==3)continue
   peripheral.handle({type:'peripheral-action',token:'video-'+(++videoActionSequence),workerEpoch,source:'video',
    command:'knob',action:kind===1?'rotate':kind===2?'press':'back',
    steps:kind===1?value:undefined,down:kind===2?value===1:undefined,pressId:kind===2?String(id):undefined,
    expiresAt:Date.now()+350})
  }
  if(addon.macplayTakeWindowAction()===1 && !stopping){process.stdout.write(JSON.stringify({disconnected:true,manual:true,reason:'主动断开连接'})+'\n');shutdown()}
 }catch(e){console.error(e)}
},8)
readline.createInterface({input:process.stdin}).on('line',line=>{
 if(line==='show'){if(videoReady)showVideoWindow();else log('等待CarPlay视频')}
 try {
  const update=JSON.parse(line)
  if(update.type==='peripheral-action'&&update.source==='main')peripheral.handle(update)
  if(update.type==='peripheral-release' && update.source==='main' && update.workerEpoch===peripheralEpoch && typeof update.pressId==='string') {
   peripheral.releaseSource('main',update.pressId)
  }
  if(update.type==='simulation-settings')simulationSettings(update)
  if(update.command==='language' && typeof update.language==='string')addon.macplaySetWindowLanguage(update.language)
  if(update.command==='seek' && active && videoReady && phoneInfo?.deviceId) {
   const ms=Number(update.positionMs),id=String(update.requestId||'')
   if(Number.isInteger(ms)&&ms>=0&&ms<=0xffffffff&&id) {
    helperControl.seekPlayback(phoneInfo.deviceId,ms,id,typeof update.trackId==='string'?update.trackId:undefined)
     .catch(()=>process.stdout.write(JSON.stringify({type:'seekResult',requestId:id,sent:false})+'\n'))
   }
  }
  if(update.command==='audio-devices') {
   if(typeof update.inputDevice==='string' && typeof update.outputDevice==='string') {
    settings.inputDevice=update.inputDevice;settings.outputDevice=update.outputDevice
    for(const stack of sessions)stack.setAudioDevices(update.inputChanged===true,update.outputChanged===true)
   }
  }
  if(update.command==='audio') {
   settings.volume=audioLevel(update.volume,settings.volume??1)
   settings.callVolume=audioLevel(update.callVolume,settings.callVolume??1)
   settings.audioEnabled=!!update.enabled
   for(const stack of sessions){stack.setStreamVolume(3,settings.volume,0);stack.setStreamVolume(2,settings.callVolume,0);stack.setAudioActive(settings.audioEnabled)}
  }
 } catch {}
 if(line.startsWith('media ')){const index=Number(line.slice(6));if(Number.isInteger(index)&&index>=1&&index<=5)active?.sendMedia(index)}
 if(line==='stop')shutdown()
})
const startupDeadline=setTimeout(()=>{
 if(!stopping&&!videoReady&&!fallbackPending){
  diagnostic('handoff-summary',discovery?.summary())
  disconnect('连接启动超时')
 }
},90000)
function shutdown() {
 if(stopping)return
 stopping=true
 discovery?.destroy()
 clearTimeout(discoveryStartup)
 clearTimeout(startupDeadline)
 networkDeadline.cancel()
 videoDeadline.cancel()
 frameRateGuard.cancel()
 clearInterval(pump)
 clearInterval(mediaStats)
 let finished=false
 const finish=()=>{
  if(finished)return
  finished=true
  for(const [socket,timer] of connectionTimers){clearTimeout(timer);socket.destroy()}
  for(const s of sessions)s.stop()
  addon.macplayCloseVideoWindow()
  server.close()
  helper.kill('SIGTERM')
  setTimeout(()=>process.exit(0),300).unref()
 }
 const timeout=setTimeout(finish,250)
 peripheral.release().then(()=>{clearTimeout(timeout);finish()},()=>{})
}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);process.stdin.on('end',shutdown)
