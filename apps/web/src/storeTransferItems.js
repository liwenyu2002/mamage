import { addMany } from './services/transferStore';
import { Toast } from './ui';

export default async function storeTransferItems(items) {
  const result = await addMany(items);
  if (!result) return;
  const { added, duplicates, full, invalid, memoryOnly } = result;
  const parts = [];
  if (added) parts.push(`已存入 ${added} 项`);
  if (duplicates) parts.push(`${duplicates} 项已在中转站`);
  if (full) parts.push(`空间已满，${full} 项未存入`);
  if (invalid) parts.push(`${invalid} 项缺少素材信息`);
  if (memoryOnly) parts.push('浏览器未能保存，刷新后会丢失此次新增素材');
  const message = parts.join('，');
  if (full || invalid || memoryOnly) Toast.warning(message);
  else if (added) Toast.success(message);
  else if (duplicates) Toast.info(message);
}
