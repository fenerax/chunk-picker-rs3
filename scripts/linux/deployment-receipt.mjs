import path from 'node:path';
import { json, sha } from './files.mjs';
import { digestValue } from '../private-companion/release-identity.mjs';

const reviewError = () => Object.assign(new Error('VPS additions require explicit review.'), { code: 'OPERATOR_ADDITIONS_REVIEW' });

export function additionsForPicker(review, id) {
  if (!(review instanceof Map)) return review;
  if (!review.has(id)) throw reviewError();
  return review.get(id);
}

export function hasAdditions(review) {
  return review instanceof Map ? [...review.values()].some(rows => rows.length > 0) : Boolean(review?.length);
}

// Receipt refusal is a read-only preflight, shared by both operator modes.
export async function reviewedDeploymentAdditions(evidence, pointer, current, candidate) {
  if (!evidence || evidence === '--stopped') return;
  const receipt = await json(evidence);
  if (receipt.previousPointerSha256 !== sha(current.pointerBytes) || receipt.candidateIdentity !== candidate.identity
    || path.resolve(receipt.pointer) !== path.resolve(pointer)) throw new Error('Staged deployment receipt changed.');
  if (receipt.savedIdentityAdditionsReviewed !== true) throw reviewError();
  const { pickerAdditions } = receipt;
  if (pickerAdditions !== undefined) {
    if (!current.config.multiPicker || !candidate.config.multiPicker || receipt.savedIdentityAdditions !== undefined
      || !Array.isArray(pickerAdditions) || !pickerAdditions.length
      || digestValue({ pickerAdditions }) !== receipt.savedIdentityAdditionsDigest) throw reviewError();
    const byId = new Map();
    for (const row of pickerAdditions) {
      if (typeof row?.pickerId !== 'string' || !row.pickerId || byId.has(row.pickerId) || !Array.isArray(row.additions)) throw reviewError();
      byId.set(row.pickerId, row.additions);
    }
    return byId;
  }
  if (!Array.isArray(receipt.savedIdentityAdditions)
    || digestValue(receipt.savedIdentityAdditions) !== receipt.savedIdentityAdditionsDigest) {
    throw reviewError();
  }
  return receipt.savedIdentityAdditions;
}
