// @ts-check
/** @typedef {{id:string,name:string,kind:string,parent:string,size:string,storage:string,trash?:boolean}} DemoFile */
/** @typedef {{id:string,item:DemoFile,value:number,cancelled?:boolean}} Transfer */
/** @type {DemoFile[]} */
export const files = [
  {id:'projects',name:'项目资料',kind:'folder',parent:'',size:'',storage:''},
  {id:'photos',name:'相册',kind:'folder',parent:'',size:'',storage:''},
  {id:'assets',name:'设计素材',kind:'folder',parent:'projects',size:'',storage:''},
  {id:'coast',name:'海岸日落.jpg',kind:'image',parent:'',size:'4.2 MB',storage:'R2'},
  {id:'walk',name:'周末散步.mp4',kind:'video',parent:'',size:'28.4 MB',storage:'Telegram'},
  {id:'notes',name:'项目会议纪要.pdf',kind:'document',parent:'projects',size:'640 KB',storage:'R2'},
  {id:'voice',name:'语音备忘.m4a',kind:'audio',parent:'photos',size:'1.2 MB',storage:'Telegram'},
  {id:'cover',name:'封面参考.webp',kind:'image',parent:'assets',size:'284 KB',storage:'R2'},
  {id:'old',name:'旧版说明.txt',kind:'document',parent:'',size:'8 KB',storage:'R2',trash:true}
];

/** @type {Transfer[]} */
export const transfers = [];
export const types = { image:'图片', video:'视频', audio:'音频', document:'文档' };

/** @param {string} id @returns {DemoFile|undefined} */
export const findFile = id => files.find(f=>f.id===id);

/** @param {string} id @returns {string} */
export const folderName = id => findFile(id)?.name || '全部文件';

/** @param {File} file @param {string} parent @param {string} storage @returns {Transfer} */
export function stage(file,parent,storage) {
  const id = 'local-' + (transfers.length + 1);
  const kind = file.type.split('/')[0];
  const item = {id,name:file.name,kind:Object.hasOwn(types,kind)?kind:'document',parent,storage,
    size:file.size>=1048576?`${(file.size/1048576).toFixed(1)} MB`:`${Math.max(1,Math.round(file.size/1024))} KB`};
  const row = {id,item,value:0};
  transfers.unshift(row);
  return row;
}
