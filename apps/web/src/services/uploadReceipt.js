export function requireUploadReceipt(result, id = result?.id) {
  if (!id) throw new Error('上传回执缺少媒体 ID');
  return result;
}

export function markUploadUnconfirmed(error, message = '服务器未能确认上传结果，请在相册中核对') {
  error.uploadCompletionUnknown = true;
  error.userMessage = message;
  return error;
}

// Completing the same direct-upload session can recover a receipt without retransmitting bytes.
export async function confirmDirectUpload(send, { readId = result => result?.id, message } = {}) {
  const confirm = async () => {
    const result = await send();
    return requireUploadReceipt(result, readId(result));
  };
  try {
    return await confirm();
  } catch (error) {
    if (error.status && error.status < 500 && ![408, 409, 429].includes(error.status)) {
      error.directUploadCompletionRejected = true;
      throw error;
    }
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  try {
    return await confirm();
  } catch (error) {
    error.directUploadCompletionUnknown = true;
    throw markUploadUnconfirmed(error, message);
  }
}
