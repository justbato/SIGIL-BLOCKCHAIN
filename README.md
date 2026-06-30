# SIGIL — Anchor Program

On-chain academic record anchoring on Solana.
Built with Anchor 0.30.1.

---

## What this program does

SIGIL stores tamper-proof hashes of academic result sets on Solana.
Every time a course adviser commits results in the SIGIL frontend,
a SHA-256 hash of that result set is sent to this program and stored
in a Program Derived Address (PDA). Anyone can verify a transcript by
checking if the verification string matches what's stored on-chain.

---

## Instructions

| Instruction            | Who calls it          | What it does                                        |
|------------------------|-----------------------|-----------------------------------------------------|
| `register_institution` | University admin      | Creates an on-chain institution record (one-time)   |
| `anchor_result_hash`   | Course adviser wallet | Stores result hash + verification string on-chain   |
| `verify_result_hash`   | Anyone                | Emits a VerificationResult event (read-only)        |
| `transfer_authority`   | Admin or backup wallet| Hands admin control to a new wallet (recovery path) |
| `update_backup_wallet` | University admin      | Updates the emergency recovery wallet               |

---

## Accounts

### InstitutionRecord
PDA: `["sigil_institution", institution_id]`

One account per institution. Stores authority, backup wallet, name,
and a running count of how many result sets have been anchored.

### ResultAnchorAccount
PDA: `["sigil_anchor", institution_id, course_id]`

One account per course per institution. On first result upload it is
created (init_if_needed). On correction (re-upload) the same account
is reused — hash and timestamp overwritten, anchor_count incremented.
The old hash is always preserved in the emitted ResultAnchored event.

---

## Setup

### 1. Install toolchain

```bash
# Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source $HOME/.cargo/env

# Solana CLI
sh -c "$(curl -sSfL https://release.solana.com/v1.18.0/install)"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# Anchor via AVM
cargo install --git https://github.com/coral-xyz/anchor avm --locked
avm install 0.30.1
avm use 0.30.1

# Verify
rustc --version     # >= 1.75.0
solana --version    # >= 1.18.0
anchor --version    # 0.30.1
```

### 2. Create a Solana wallet

```bash
solana-keygen new --outfile ~/.config/solana/id.json
solana config set --url devnet
solana airdrop 2
solana balance
```

### 3. Build

```bash
cd sigil_program
anchor build
```

This will:
- Compile the Rust program to BPF bytecode
- Generate `target/idl/sigil.json` (the IDL)
- Generate `target/types/sigil.ts` (TypeScript types)

### 4. Get your program ID

```bash
anchor keys list
# Output: sigil: 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU
```

Paste this into two places:

**`programs/sigil/src/lib.rs` line 3:**
```rust
declare_id!("YOUR_PROGRAM_ID_HERE");
```

**`Anchor.toml`:**
```toml
[programs.devnet]
sigil = "YOUR_PROGRAM_ID_HERE"
```

Then rebuild:
```bash
anchor build
```

### 5. Deploy to devnet

```bash
anchor deploy --provider.cluster devnet
# Program Id: YOUR_PROGRAM_ID_HERE
# Deploy success
```

### 6. Copy IDL to the SIGIL frontend

```bash
# From inside sigil_program/
cp target/idl/sigil.json ../sigil-frontend/src/lib/sigil_idl.json
```

Then in `sigil-frontend/src/lib/anchor.ts`, replace the inline IDL stub:
```typescript
import IDL from "./sigil_idl.json";
```

### 7. Set env vars in the frontend

```bash
# sigil-frontend/.env
VITE_PROGRAM_ID=YOUR_PROGRAM_ID_HERE
VITE_SOLANA_RPC=https://api.devnet.solana.com
```

---

## Run tests

```bash
# Install test dependencies
yarn install

# Run against localnet (spins up a local validator automatically)
anchor test

# Run against devnet
anchor test --provider.cluster devnet
```

Expected output:
```
sigil
  register_institution
    ✓ registers a new institution
    ✓ rejects duplicate registration
    ✓ rejects institution_id over 64 chars
  anchor_result_hash
    ✓ anchors a result hash for the first time
    ✓ re-anchors on correction (same course, new hash)
    ✓ increments institution anchor_count per commit
    ✓ rejects zero hash
    ✓ rejects unauthorized signer
  verify_result_hash
    ✓ emits matching verification event for correct hash
    ✓ emits non-matching event for wrong hash
  transfer_authority
    ✓ transfers authority to a new wallet
    ✓ allows backup wallet to transfer authority
    ✓ rejects unauthorized transfer attempt
  update_backup_wallet
    ✓ updates the backup wallet
    ✓ rejects non-authority update
  PDA derivation
    ✓ produces deterministic PDAs for institution + course pairs

  16 passing
```

---

## Deploy to mainnet

```bash
# You need real SOL (approx 0.5 SOL for deployment)
solana config set --url mainnet-beta

# Update Anchor.toml
# [programs.mainnet]
# sigil = "YOUR_MAINNET_PROGRAM_ID"

anchor deploy --provider.cluster mainnet-beta
```

Update frontend `.env`:
```bash
VITE_SOLANA_RPC=https://api.mainnet-beta.solana.com
VITE_PROGRAM_ID=YOUR_MAINNET_PROGRAM_ID
```

---

## Project structure

```
sigil_program/
├── programs/
│   └── sigil/
│       ├── Cargo.toml          ← Rust package config
│       └── src/
│           └── lib.rs          ← The full smart contract
├── tests/
│   └── sigil.ts                ← TypeScript test suite (16 tests)
├── Anchor.toml                 ← Cluster config, wallet path, program IDs
├── Cargo.toml                  ← Rust workspace
├── package.json                ← Test runner dependencies
├── tsconfig.json               ← TypeScript config for tests
└── sigil_idl.json              ← Hand-written IDL (replace with generated one after build)
```

---

## How the verification string works

When `anchor_result_hash` is called, a verification string is built:

```
SIGIL-<first 16 hex chars of SHA-256 hash>-<base64url of last 8 bytes>
```

Example:
```
SIGIL-7a3f9c2d1e4b8a0f-aGk3LwQ4Xz8
```

This string is:
1. Stored in the `ResultAnchorAccount` on-chain
2. Stored in the `blockchain_anchors` table in Supabase
3. Embedded in every exported transcript PDF

To verify, the frontend:
1. Looks up the verification string in Supabase → gets institution_id + course_id
2. Derives the PDA from those values
3. Fetches the PDA account from Solana
4. Compares the stored verification string to what was provided
5. If they match → transcript is authentic

---

## Security notes

- Only the registered institution authority wallet can anchor hashes
- The backup wallet can transfer authority but cannot anchor results directly
- Zero hashes are rejected (prevents accidental or malicious empty commits)
- Strings are length-bounded on-chain (institution_id: 64, course_id: 64)
- `init_if_needed` is used intentionally for correction support — the old
  hash is always preserved in the emitted event log on Solana, which is
  permanent and immutable even if the account data is overwritten
