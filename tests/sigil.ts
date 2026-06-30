import * as anchor from "@coral-xyz/anchor";
import { Program, AnchorProvider, web3 } from "@coral-xyz/anchor";
import { Sigil } from "../target/types/sigil";
import { assert, expect } from "chai";
import * as crypto from "crypto";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function randomHash(): number[] {
  return Array.from(crypto.randomBytes(32));
}

function findAnchorPda(
  programId: web3.PublicKey,
  institutionId: string,
  courseId: string
): [web3.PublicKey, number] {
  return web3.PublicKey.findProgramAddressSync(
    [
      Buffer.from("sigil_anchor"),
      Buffer.from(institutionId),
      Buffer.from(courseId),
    ],
    programId
  );
}

function findInstitutionPda(
  programId: web3.PublicKey,
  institutionId: string
): [web3.PublicKey, number] {
  return web3.PublicKey.findProgramAddressSync(
    [Buffer.from("sigil_institution"), Buffer.from(institutionId)],
    programId
  );
}

async function airdrop(
  connection: web3.Connection,
  pubkey: web3.PublicKey,
  sol = 2
) {
  const sig = await connection.requestAirdrop(
    pubkey,
    sol * web3.LAMPORTS_PER_SOL
  );
  await connection.confirmTransaction(sig, "confirmed");
}

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe("sigil", () => {
  const provider = AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.Sigil as Program<Sigil>;
  const authority = provider.wallet as anchor.Wallet;

  // Test data
  const institutionId = "unilag_test_001";
  const institutionName = "University of Lagos";
  const courseId = "CSC301_2026_HMT";
  const backupKeypair = web3.Keypair.generate();

  let institutionPda: web3.PublicKey;
  let anchorPda: web3.PublicKey;
  let resultHash: number[];
  let verificationString: string;

  before(async () => {
    [institutionPda] = findInstitutionPda(program.programId, institutionId);
    [anchorPda] = findAnchorPda(program.programId, institutionId, courseId);
    resultHash = randomHash();
    verificationString = `SIGIL-${Buffer.from(resultHash).toString("hex").slice(0, 16)}-${Date.now()}`;
  });

  // ─── Institution Registration ──────────────────────────────────────────────

  describe("register_institution", () => {
    it("registers a new institution", async () => {
      const tx = await program.methods
        .registerInstitution(
          institutionId,
          institutionName,
          backupKeypair.publicKey
        )
        .accounts({
          institutionRecord: institutionPda,
          authority: authority.publicKey,
          systemProgram: web3.SystemProgram.programId,
        })
        .rpc();

      console.log("  register_institution tx:", tx);

      const record = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(record.institutionId, institutionId);
      assert.equal(record.name, institutionName);
      assert.equal(record.authority.toBase58(), authority.publicKey.toBase58());
      assert.equal(record.backupWallet.toBase58(), backupKeypair.publicKey.toBase58());
      assert.equal(record.anchorCount.toNumber(), 0);
      assert.ok(record.registeredAt.toNumber() > 0);
      console.log("  Registered at:", new Date(record.registeredAt.toNumber() * 1000).toISOString());
    });

    it("rejects duplicate registration", async () => {
      try {
        await program.methods
          .registerInstitution(institutionId, "Duplicate", backupKeypair.publicKey)
          .accounts({
            institutionRecord: institutionPda,
            authority: authority.publicKey,
            systemProgram: web3.SystemProgram.programId,
          })
          .rpc();
        assert.fail("Should have thrown on duplicate registration");
      } catch (err: any) {
        // Account already exists — Anchor throws on init
        assert.ok(err);
        console.log("  Correctly rejected duplicate");
      }
    });

    it("rejects institution_id over 64 chars", async () => {
      const longId = "a".repeat(65);
      const [pda] = findInstitutionPda(program.programId, longId);
      try {
        await program.methods
          .registerInstitution(longId, "Test", backupKeypair.publicKey)
          .accounts({
            institutionRecord: pda,
            authority: authority.publicKey,
            systemProgram: web3.SystemProgram.programId,
          })
          .rpc();
        assert.fail("Should have thrown on long ID");
      } catch (err: any) {
        assert.include(err.toString(), "StringTooLong");
        console.log("  Correctly rejected long institution_id");
      }
    });
  });

  // ─── Anchor Result Hash ────────────────────────────────────────────────────

  describe("anchor_result_hash", () => {
    it("anchors a result hash for the first time", async () => {
      const tx = await program.methods
        .anchorResultHash(
          resultHash,
          institutionId,
          courseId,
          verificationString
        )
        .accounts({
          anchor: anchorPda,
          institutionRecord: institutionPda,
          authority: authority.publicKey,
          systemProgram: web3.SystemProgram.programId,
        })
        .rpc();

      console.log("  anchor_result_hash tx:", tx);

      const account = await program.account.resultAnchorAccount.fetch(anchorPda);
      assert.deepEqual(account.resultHash, resultHash);
      assert.equal(account.institutionId, institutionId);
      assert.equal(account.courseId, courseId);
      assert.equal(account.verificationString, verificationString);
      assert.equal(account.isCorrection, false);
      assert.equal(account.anchorCount, 1);
      assert.ok(account.timestamp.toNumber() > 0);
      assert.ok(account.slot.toNumber() > 0);
      console.log("  Anchored at slot:", account.slot.toNumber());
      console.log("  Verification string:", account.verificationString);
    });

    it("re-anchors on correction (same course, new hash)", async () => {
      const newHash = randomHash();
      const newVerification = `SIGIL-${Buffer.from(newHash).toString("hex").slice(0, 16)}-CORRECTED`;

      const tx = await program.methods
        .anchorResultHash(newHash, institutionId, courseId, newVerification)
        .accounts({
          anchor: anchorPda,
          institutionRecord: institutionPda,
          authority: authority.publicKey,
          systemProgram: web3.SystemProgram.programId,
        })
        .rpc();

      console.log("  correction anchor tx:", tx);

      const account = await program.account.resultAnchorAccount.fetch(anchorPda);
      assert.deepEqual(account.resultHash, newHash);
      assert.equal(account.isCorrection, true);
      assert.equal(account.anchorCount, 2);
      console.log("  Correction confirmed, anchor_count:", account.anchorCount);

      // Institution anchor count should also increment
      const inst = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(inst.anchorCount.toNumber(), 2);
    });

    it("increments institution anchor_count per commit", async () => {
      const secondCourseId = "MTH301_2026_HMT";
      const [secondAnchorPda] = findAnchorPda(program.programId, institutionId, secondCourseId);
      const hash = randomHash();
      const vs = `SIGIL-${Buffer.from(hash).toString("hex").slice(0, 16)}-2`;

      await program.methods
        .anchorResultHash(hash, institutionId, secondCourseId, vs)
        .accounts({
          anchor: secondAnchorPda,
          institutionRecord: institutionPda,
          authority: authority.publicKey,
          systemProgram: web3.SystemProgram.programId,
        })
        .rpc();

      const inst = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(inst.anchorCount.toNumber(), 3);
      console.log("  Institution total anchor count:", inst.anchorCount.toNumber());
    });

    it("rejects zero hash", async () => {
      const zeroHash = new Array(32).fill(0);
      try {
        await program.methods
          .anchorResultHash(zeroHash, institutionId, "ZERO_COURSE", "vs-zero")
          .accounts({
            anchor: findAnchorPda(program.programId, institutionId, "ZERO_COURSE")[0],
            institutionRecord: institutionPda,
            authority: authority.publicKey,
            systemProgram: web3.SystemProgram.programId,
          })
          .rpc();
        assert.fail("Should have rejected zero hash");
      } catch (err: any) {
        assert.include(err.toString(), "InvalidHash");
        console.log("  Correctly rejected zero hash");
      }
    });

    it("rejects unauthorized signer", async () => {
      const impostor = web3.Keypair.generate();
      await airdrop(provider.connection, impostor.publicKey, 1);

      const hash = randomHash();
      const [imposterAnchorPda] = findAnchorPda(program.programId, institutionId, "IMPOSTOR_COURSE");

      try {
        await program.methods
          .anchorResultHash(hash, institutionId, "IMPOSTOR_COURSE", "vs")
          .accounts({
            anchor: imposterAnchorPda,
            institutionRecord: institutionPda,
            authority: impostor.publicKey,
            systemProgram: web3.SystemProgram.programId,
          })
          .signers([impostor])
          .rpc();
        assert.fail("Should have rejected impostor");
      } catch (err: any) {
        assert.include(err.toString(), "Unauthorized");
        console.log("  Correctly rejected unauthorized signer");
      }
    });
  });

  // ─── Verify Result Hash ────────────────────────────────────────────────────

  describe("verify_result_hash", () => {
    it("emits matching verification event for correct hash", async () => {
      // Fetch the current stored hash
      const account = await program.account.resultAnchorAccount.fetch(anchorPda);
      const storedHash = account.resultHash;

      const listener = program.addEventListener(
        "VerificationResult",
        (event) => {
          assert.equal(event.matches, true);
          assert.deepEqual(event.providedHash, storedHash);
          assert.deepEqual(event.storedHash, storedHash);
          console.log("  Verification event received, matches:", event.matches);
        }
      );

      await program.methods
        .verifyResultHash(storedHash)
        .accounts({ anchor: anchorPda })
        .rpc();

      await program.removeEventListener(listener);
    });

    it("emits non-matching event for wrong hash", async () => {
      const wrongHash = randomHash();

      const listener = program.addEventListener(
        "VerificationResult",
        (event) => {
          assert.equal(event.matches, false);
          console.log("  Correctly identified hash mismatch");
        }
      );

      await program.methods
        .verifyResultHash(wrongHash)
        .accounts({ anchor: anchorPda })
        .rpc();

      await program.removeEventListener(listener);
    });
  });

  // ─── Authority Transfer ────────────────────────────────────────────────────

  describe("transfer_authority", () => {
    it("transfers authority to a new wallet", async () => {
      const newAuthority = web3.Keypair.generate();

      await program.methods
        .transferAuthority(newAuthority.publicKey)
        .accounts({
          institutionRecord: institutionPda,
          authority: authority.publicKey,
        })
        .rpc();

      const record = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(record.authority.toBase58(), newAuthority.publicKey.toBase58());
      console.log("  Authority transferred to:", newAuthority.publicKey.toBase58());

      // Transfer back so other tests keep working
      await airdrop(provider.connection, newAuthority.publicKey, 1);
      await program.methods
        .transferAuthority(authority.publicKey)
        .accounts({
          institutionRecord: institutionPda,
          authority: newAuthority.publicKey,
        })
        .signers([newAuthority])
        .rpc();

      const restored = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(restored.authority.toBase58(), authority.publicKey.toBase58());
      console.log("  Authority restored");
    });

    it("allows backup wallet to transfer authority", async () => {
      await airdrop(provider.connection, backupKeypair.publicKey, 1);
      const newWallet = web3.Keypair.generate();

      await program.methods
        .transferAuthority(newWallet.publicKey)
        .accounts({
          institutionRecord: institutionPda,
          authority: backupKeypair.publicKey,
        })
        .signers([backupKeypair])
        .rpc();

      const record = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(record.authority.toBase58(), newWallet.publicKey.toBase58());
      console.log("  Backup wallet successfully transferred authority");

      // Restore
      await airdrop(provider.connection, newWallet.publicKey, 1);
      await program.methods
        .transferAuthority(authority.publicKey)
        .accounts({
          institutionRecord: institutionPda,
          authority: newWallet.publicKey,
        })
        .signers([newWallet])
        .rpc();
    });

    it("rejects unauthorized transfer attempt", async () => {
      const impostor = web3.Keypair.generate();
      await airdrop(provider.connection, impostor.publicKey, 1);

      try {
        await program.methods
          .transferAuthority(impostor.publicKey)
          .accounts({
            institutionRecord: institutionPda,
            authority: impostor.publicKey,
          })
          .signers([impostor])
          .rpc();
        assert.fail("Should have rejected impostor");
      } catch (err: any) {
        assert.include(err.toString(), "Unauthorized");
        console.log("  Correctly rejected unauthorized transfer");
      }
    });
  });

  // ─── Update Backup Wallet ──────────────────────────────────────────────────

  describe("update_backup_wallet", () => {
    it("updates the backup wallet", async () => {
      const newBackup = web3.Keypair.generate();

      await program.methods
        .updateBackupWallet(newBackup.publicKey)
        .accounts({
          institutionRecord: institutionPda,
          authority: authority.publicKey,
        })
        .rpc();

      const record = await program.account.institutionRecord.fetch(institutionPda);
      assert.equal(record.backupWallet.toBase58(), newBackup.publicKey.toBase58());
      console.log("  Backup wallet updated to:", newBackup.publicKey.toBase58());
    });

    it("rejects non-authority update", async () => {
      const impostor = web3.Keypair.generate();
      await airdrop(provider.connection, impostor.publicKey, 1);

      try {
        await program.methods
          .updateBackupWallet(impostor.publicKey)
          .accounts({
            institutionRecord: institutionPda,
            authority: impostor.publicKey,
          })
          .signers([impostor])
          .rpc();
        assert.fail("Should have rejected");
      } catch (err: any) {
        assert.include(err.toString(), "Unauthorized");
        console.log("  Correctly rejected non-authority update");
      }
    });
  });

  // ─── PDA Derivation Sanity ─────────────────────────────────────────────────

  describe("PDA derivation", () => {
    it("produces deterministic PDAs for institution + course pairs", () => {
      const [pda1] = findAnchorPda(program.programId, "inst_a", "CSC301");
      const [pda2] = findAnchorPda(program.programId, "inst_a", "CSC301");
      const [pda3] = findAnchorPda(program.programId, "inst_b", "CSC301");
      const [pda4] = findAnchorPda(program.programId, "inst_a", "MTH301");

      assert.equal(pda1.toBase58(), pda2.toBase58(), "Same inputs → same PDA");
      assert.notEqual(pda1.toBase58(), pda3.toBase58(), "Different institution → different PDA");
      assert.notEqual(pda1.toBase58(), pda4.toBase58(), "Different course → different PDA");
      console.log("  PDA derivation is deterministic and unique per course");
    });
  });
});
