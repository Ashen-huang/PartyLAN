import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../deploy/sfu-client.js',import.meta.url),'utf8');
test('a viewer negotiates the offered codec without sender capabilities or codec preferences', async()=>{
    const events = [];
    let socket;
    class Peer {
        constructor() { events.push('peer'); }
        async setRemoteDescription(offer) { this.remoteDescription=offer; events.push('offer'); }
        async addIceCandidate(candidate) { events.push(['ice',candidate.candidate]); }
        async createAnswer() { events.push('answer'); return {type:'answer',sdp:'v=0\r\n'}; }
        async setLocalDescription(answer) { this.localDescription=answer; }
    }
    class Socket {
        static OPEN=1;
        constructor(){socket=this; this.readyState=1;}
        send(raw){events.push(JSON.parse(raw).type);}
    }
    const context = vm.createContext({
        location:{host:'example.test'},console:{log(){}},
        window:{RTCPeerConnection:Peer,addEventListener(){}}, WebSocket:Socket,
        MediaStream:class {}, RTCIceCandidate:class {constructor(init){Object.assign(this,init);}},
        setTimeout,clearTimeout,
    });
    vm.runInContext(source,context);
    context.GC_SFU.connect('room','viewer',{});
    socket.onopen();
    socket.onmessage({data:JSON.stringify({type:'ice-candidate',ice:{candidate:'candidate:before-offer'}})});
    socket.onmessage({data:JSON.stringify({type:'offer',sdp:'v=0\r\n'})});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(events,['peer','offer',['ice','candidate:before-offer'],'answer','answer']);
});
