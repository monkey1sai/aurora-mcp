// In-memory stand-in for Durable Object storage, shared by the cloud and licensing tests.
export class Storage {
  constructor(){this.values=new Map();}
  async get(k){return structuredClone(this.values.get(k));}
  async put(k,v){this.values.set(k,structuredClone(v));}
  async delete(k){return this.values.delete(k);}
  async list({prefix=''}={}){
    const out=new Map();
    for(const k of [...this.values.keys()].sort())if(k.startsWith(prefix))out.set(k,structuredClone(this.values.get(k)));
    return out;
  }
  async setAlarm(time){this.alarm=time;}
  async getAlarm(){return this.alarm??null;}
  async deleteAll(){this.values.clear();}
  async transaction(fn){return fn(this);}
}
