// Used by classic pages, which load Vue's global bundle instead of importing it.
type ClassicVueGetters<T> = {[K in keyof T]: T[K] extends (...args:never[])=>infer R ? R : never};
type ClassicVueInstance<D,C,M> = D & ClassicVueGetters<C> & M & {
  $nextTick<T>(task?:()=>T):Promise<Awaited<T>>;
  $el:HTMLElement; $refs:Record<string,Element|Element[]|undefined>;
};
type ClassicVueApp<D,C,M> = {
  mount(host:Element|string):ClassicVueInstance<D,C,M>;unmount():void;
  component(name:string, definition:object):ClassicVueApp<D,C,M>;
  directive(name:string, hooks:object):ClassicVueApp<D,C,M>;
};
type ClassicOptionsInstance<O> = ClassicVueInstance<
  O extends {data:(...a:never[])=>infer D}?D:object,
  O extends {computed:infer C}?C:object,
  O extends {methods:infer M}?M:object>;
/** Runtime fields supplied by separately loaded mixins or installed in created(). */
type ClassicVueFactory<Extra extends object=object> = <O extends object>(
  options:O & ThisType<Omit<ClassicOptionsInstance<O>,keyof Extra> & Extra>
) => Omit<ClassicVueApp<object,object,object>,'mount'> & {
  mount(host:Element|string):Omit<ClassicOptionsInstance<O>,keyof Extra> & Extra
};
interface ClassicVue {
  createApp:ClassicVueFactory;
  computed<T>(read:()=>T):{readonly value:T};
  watchSyncEffect(fn:()=>void):()=>void;
  reactive<T extends object>(value:T):T;
  shallowReactive<T extends object>(value:T):T;
  ref<T>(value:T):{value:T};
  shallowRef<T>(value:T):{value:T};
  markRaw<T extends object>(value:T):T;
  nextTick():Promise<void>;
  nextTick<T>(callback:()=>T):Promise<Awaited<T>>;
  watch<T>(source:(()=>T)|{value:T},fn:(value:T,old:T,onCleanup:(cb:()=>void)=>void)=>void,opts?:{deep?:boolean;immediate?:boolean;flush?:'pre'|'post'|'sync'}):()=>void;
  watch<T extends readonly unknown[]>(source:{[K in keyof T]:(()=>T[K])|{value:T[K]}},fn:(value:T,old:T,onCleanup:(cb:()=>void)=>void)=>void,opts?:{deep?:boolean;immediate?:boolean;flush?:'pre'|'post'|'sync'}):()=>void;
  onMounted(fn:()=>void):void;onBeforeUnmount(fn:()=>void):void;
  resolveDirective(name:string):object|undefined;withDirectives(node:object,directives:unknown[][]):object;
  h(type:string|object,propsOrChildren?:object|string|number,children?:unknown):object;
  TransitionGroup:object;
}
declare var Vue:ClassicVue;
interface Window { Vue:ClassicVue; }
