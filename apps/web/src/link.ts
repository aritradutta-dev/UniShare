import type { ClientMessage } from '@unishare/shared/protocol'
type Signal = Extract<ClientMessage, { type: 'WEBRTC_SIGNAL' }>['payload']
export class Link {
  pc: RTCPeerConnection
  chat?: RTCDataChannel
  candidates: RTCIceCandidateInit[] = []
  offerer: boolean
  private signal: (data: Signal) => void
  constructor(
    iceServers: RTCIceServer[],
    offerer: boolean,
    signal: (data: Signal) => void,
    events: {
      receive: (data: string) => void
      file: (dc: RTCDataChannel) => void
      status: (connected: boolean) => void
    },
  ) {
    this.pc = new RTCPeerConnection({ iceServers })
    this.signal = signal
    this.offerer = offerer
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate)
        signal({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          usernameFragment: candidate.usernameFragment,
        })
    }
    this.pc.onconnectionstatechange = () => events.status(this.pc.connectionState === 'connected')
    const attach = (dc: RTCDataChannel) => {
      if (dc.label === 'chat') {
        this.chat = dc
        dc.onmessage = ({ data }) => {
          if (typeof data === 'string' && data.length < 65536) events.receive(data)
        }
        dc.onopen = () => events.status(true)
        dc.onclose = () => events.status(false)
      } else if (dc.label.startsWith('file-')) events.file(dc)
      else dc.close()
    }
    this.pc.ondatachannel = (e) => attach(e.channel)
    if (offerer) attach(this.pc.createDataChannel('chat', { ordered: true }))
  }
  async offer() {
    await this.pc.setLocalDescription(await this.pc.createOffer())
    this.signal(this.pc.localDescription!.toJSON())
  }
  async apply(data: Signal) {
    const pc = this.pc
    if ('candidate' in data) {
      if (!pc.remoteDescription) this.candidates.push(data)
      else await pc.addIceCandidate(data)
      return
    }
    if (data.type !== (this.offerer ? 'answer' : 'offer')) return
    await pc.setRemoteDescription(data as RTCSessionDescriptionInit)
    for (const c of this.candidates.splice(0)) await pc.addIceCandidate(c)
    if (!this.offerer) {
      await pc.setLocalDescription(await pc.createAnswer())
      this.signal(pc.localDescription!.toJSON())
    }
  }
  async mode() {
    const stats = await this.pc.getStats()
    let turn = false
    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) {
        turn =
          stats.get(s.localCandidateId)?.candidateType === 'relay' ||
          stats.get(s.remoteCandidateId)?.candidateType === 'relay'
      }
    })
    return turn ? ('turn' as const) : ('direct' as const)
  }
  close() {
    this.chat?.close()
    this.pc.close()
  }
}
