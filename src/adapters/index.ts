import { AdapterRegistry } from '../core/adapter.ts';
import { googleAdapters } from './google/adapters.ts';
import { AceStep15, Qwen3Tts } from './local/audio.ts';
import { LongCatAvatar } from './local/longcat.ts';
import { Flux3Klein, HyperFlowH3, HyperFlowH3Talking, Ltx25I2V, SdCppImage, Wan22I2V, Wan22VaceFun } from './local/sdcpp.ts';
import { offlineAdapters } from './offline.ts';
import { CutFrame } from './cutframe.ts';
import { SetPlate } from './setplate.ts';
import { BlockingRender } from './blocking.ts';
import { Seedance25 } from './byteplus/seedance.ts';

/** Every built-in adapter. Adding a model means adding one adapter here; the pipeline does not change. */
export function defaultRegistry(): AdapterRegistry {
  const r = new AdapterRegistry();
  for (const a of [...googleAdapters(), new LongCatAvatar(), new SdCppImage(), new Wan22I2V(), new Wan22VaceFun(), new Flux3Klein(), new Ltx25I2V(), new HyperFlowH3(), new HyperFlowH3Talking(), new Qwen3Tts(), new AceStep15(), new CutFrame(), new SetPlate(), new BlockingRender(), new Seedance25(), ...offlineAdapters()]) r.register(a);
  return r;
}
