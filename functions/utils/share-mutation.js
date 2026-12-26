// @ts-check
/** A confirmed conflicting share write, not an uncertain database failure.
 * @returns {Error & {status:number,code:string}} */
export function shareMutationChanged() {
  return Object.assign(new Error('分享设置已变化，请刷新后再操作。'),{status:409,code:'SHARE_CHANGED'});
}
/** @returns {Error & {status:number,code:string}} */
export function shareSlugConflict() {
  return Object.assign(new Error('短链标识已被占用，请刷新后再操作。'),{status:409,code:'SLUG_CONFLICT'});
}

/**
 * The write was already confirmed (or no change was necessary), but the
 * current database state could not be read back. This is not a retry signal.
 * @param {boolean} writeConfirmed
 * @returns {Error & {status:number,code:string,writeConfirmed:boolean,stateConfirmed:boolean}}
 */
export function shareResponseUnconfirmed(writeConfirmed) {
  const message = writeConfirmed
    ? '写入已确认，但当前分享状态未能重新核对。请刷新查看，不要自动重试。'
    : '本次无需修改，但当前分享状态未能重新核对。请刷新查看，不要自动重试。';
  return Object.assign(new Error(message), {
    status: 503, code: 'SHARE_RESPONSE_UNCONFIRMED', writeConfirmed, stateConfirmed: false,
  });
}
