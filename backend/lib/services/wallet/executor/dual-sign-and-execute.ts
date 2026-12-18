// ==========================================
// Multi-signer Sui execution — player payment + AppExecutorCap owner co-sign.
// ==========================================

import { SuiClient } from '@mysten/sui/client';
import type { Keypair } from '@mysten/sui/cryptography';

export type DualSignExecuteResult =
  | { success: true; digest: string }
  | { success: false; error: string };

function signatureFromSignResult(signed: { signature: string } | string): string {
  return typeof signed === 'object' && signed !== null && 'signature' in signed
    ? signed.signature
    : String(signed);
}

/**
 * Sign with each unique keypair and submit. Use when a PTB references objects owned by multiple signers.
 */
export async function dualSignAndExecute(params: {
  client: SuiClient;
  transactionBytesBase64: string;
  signers: Keypair[];
}): Promise<DualSignExecuteResult> {
  const bytes = Buffer.from(params.transactionBytesBase64, 'base64');
  const seen = new Set<string>();
  const signatures: string[] = [];

  for (const signer of params.signers) {
    const address = signer.getPublicKey().toSuiAddress().toLowerCase();
    if (seen.has(address)) continue;
    seen.add(address);
    const signed = await signer.signTransaction(bytes);
    signatures.push(signatureFromSignResult(signed));
  }

  if (signatures.length === 0) {
    return { success: false, error: 'At least one signer is required' };
  }

  try {
    const result = await params.client.executeTransactionBlock({
      transactionBlock: bytes,
      signature: signatures.length === 1 ? signatures[0]! : signatures,
      options: { showEffects: true },
    });
    if (result.effects?.status?.status !== 'success') {
      return {
        success: false,
        error: result.effects?.status?.error ?? 'Transaction failed',
      };
    }
    return { success: true, digest: result.digest };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Player already signed; add executor (and any other) signatures then submit.
 */
export async function coSignAndExecute(params: {
  client: SuiClient;
  transactionBytesBase64: string;
  playerSignature: string;
  additionalSigners: Keypair[];
}): Promise<DualSignExecuteResult> {
  const bytes = Buffer.from(params.transactionBytesBase64, 'base64');
  const signatures = [params.playerSignature.trim()];

  for (const signer of params.additionalSigners) {
    const signed = await signer.signTransaction(bytes);
    signatures.push(signatureFromSignResult(signed));
  }

  try {
    const result = await params.client.executeTransactionBlock({
      transactionBlock: bytes,
      signature: signatures,
      options: { showEffects: true },
    });
    if (result.effects?.status?.status !== 'success') {
      return {
        success: false,
        error: result.effects?.status?.error ?? 'Transaction failed',
      };
    }
    return { success: true, digest: result.digest };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
