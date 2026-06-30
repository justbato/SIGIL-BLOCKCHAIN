use anchor_lang::prelude::*;

// Replace this with your actual program ID after running:
//   anchor build
//   anchor keys list
declare_id!("Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS");

// ─── Constants ────────────────────────────────────────────────────────────────

pub const MAX_INSTITUTION_ID_LEN: usize = 64;
pub const MAX_COURSE_ID_LEN: usize = 64;
pub const MAX_VERIFICATION_STRING_LEN: usize = 128;
pub const ANCHOR_SEED: &[u8] = b"sigil_anchor";
pub const INSTITUTION_SEED: &[u8] = b"sigil_institution";

// ─── Program ──────────────────────────────────────────────────────────────────

#[program]
pub mod sigil {
    use super::*;

    /// Register an institution on SIGIL.
    /// Called once by the university admin wallet during onboarding.
    pub fn register_institution(
        ctx: Context<RegisterInstitution>,
        institution_id: String,
        name: String,
        backup_wallet: Pubkey,
    ) -> Result<()> {
        require!(
            institution_id.len() <= MAX_INSTITUTION_ID_LEN,
            SigilError::StringTooLong
        );
        require!(!name.is_empty(), SigilError::EmptyString);

        let record = &mut ctx.accounts.institution_record;
        record.authority        = ctx.accounts.authority.key();
        record.institution_id   = institution_id.clone();
        record.name             = name;
        record.backup_wallet    = backup_wallet;
        record.anchor_count     = 0;
        record.bump             = ctx.bumps.institution_record;
        record.registered_at    = Clock::get()?.unix_timestamp;

        emit!(InstitutionRegistered {
            institution_id,
            authority: record.authority,
            registered_at: record.registered_at,
        });

        Ok(())
    }

    /// Anchor a result hash on-chain after a course result commit.
    ///
    /// Called by the course adviser's wallet immediately after the
    /// commit-results Edge Function completes successfully.
    ///
    /// The PDA is derived from institution_id + course_id, so each
    /// course has exactly one anchor account. Re-uploading (correction)
    /// calls this same instruction and the account is reused via
    /// init_if_needed — the hash and timestamp are simply overwritten.
    pub fn anchor_result_hash(
        ctx: Context<AnchorResultHash>,
        result_hash: [u8; 32],
        institution_id: String,
        course_id: String,
        verification_string: String,
    ) -> Result<()> {
        require!(
            institution_id.len() <= MAX_INSTITUTION_ID_LEN,
            SigilError::StringTooLong
        );
        require!(
            course_id.len() <= MAX_COURSE_ID_LEN,
            SigilError::StringTooLong
        );
        require!(
            verification_string.len() <= MAX_VERIFICATION_STRING_LEN,
            SigilError::StringTooLong
        );
        require!(
            result_hash != [0u8; 32],
            SigilError::InvalidHash
        );

        let anchor        = &mut ctx.accounts.anchor;
        let institution   = &mut ctx.accounts.institution_record;
        let clock         = Clock::get()?;
        let is_correction = anchor.anchor_count > 0;

        anchor.authority            = ctx.accounts.authority.key();
        anchor.result_hash          = result_hash;
        anchor.institution_id       = institution_id.clone();
        anchor.course_id            = course_id.clone();
        anchor.verification_string  = verification_string.clone();
        anchor.timestamp            = clock.unix_timestamp;
        anchor.slot                 = clock.slot;
        anchor.is_correction        = is_correction;
        anchor.anchor_count        += 1;
        anchor.bump                 = ctx.bumps.anchor;

        // Increment institution-level anchor counter
        institution.anchor_count += 1;

        emit!(ResultAnchored {
            institution_id,
            course_id,
            result_hash,
            verification_string,
            timestamp: anchor.timestamp,
            slot: anchor.slot,
            authority: anchor.authority,
            is_correction,
            anchor_count: anchor.anchor_count,
        });

        Ok(())
    }

    /// Verify a result hash directly on-chain.
    ///
    /// This is a read-only instruction — it doesn't modify state.
    /// It emits a VerificationResult event that the caller can observe.
    /// The frontend verify page calls verifyResultHash() from the
    /// Solana RPC instead, but this instruction exists for CPI usage
    /// by other programs that need on-chain proof of a result.
    pub fn verify_result_hash(
        ctx: Context<VerifyResultHash>,
        expected_hash: [u8; 32],
    ) -> Result<()> {
        let anchor = &ctx.accounts.anchor;
        let matches = anchor.result_hash == expected_hash;

        emit!(VerificationResult {
            institution_id: anchor.institution_id.clone(),
            course_id: anchor.course_id.clone(),
            provided_hash: expected_hash,
            stored_hash: anchor.result_hash,
            matches,
            timestamp: anchor.timestamp,
            verified_at: Clock::get()?.unix_timestamp,
        });

        // We emit but don't error — the caller reads the event.
        // If you want a hard revert on mismatch, uncomment:
        // require!(matches, SigilError::HashMismatch);

        Ok(())
    }

    /// Transfer institution admin authority to a new wallet.
    ///
    /// Can only be called by the current authority or the backup_wallet.
    /// This is the recovery path if an admin loses access to their wallet.
    pub fn transfer_authority(
        ctx: Context<TransferAuthority>,
        new_authority: Pubkey,
    ) -> Result<()> {
        let record = &mut ctx.accounts.institution_record;
        let caller = ctx.accounts.authority.key();

        require!(
            caller == record.authority || caller == record.backup_wallet,
            SigilError::Unauthorized
        );

        let old_authority = record.authority;
        record.authority = new_authority;

        emit!(AuthorityTransferred {
            institution_id: record.institution_id.clone(),
            old_authority,
            new_authority,
            transferred_at: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Update the backup wallet for an institution.
    /// Only the current authority can do this.
    pub fn update_backup_wallet(
        ctx: Context<UpdateBackupWallet>,
        new_backup_wallet: Pubkey,
    ) -> Result<()> {
        let record = &mut ctx.accounts.institution_record;
        record.backup_wallet = new_backup_wallet;

        emit!(BackupWalletUpdated {
            institution_id: record.institution_id.clone(),
            new_backup_wallet,
            updated_at: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }
}

// ─── Account Contexts ─────────────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(institution_id: String)]
pub struct RegisterInstitution<'info> {
    #[account(
        init,
        payer = authority,
        space = InstitutionRecord::size(&institution_id),
        seeds = [
            INSTITUTION_SEED,
            institution_id.as_bytes(),
        ],
        bump
    )]
    pub institution_record: Account<'info, InstitutionRecord>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(result_hash: [u8; 32], institution_id: String, course_id: String, verification_string: String)]
pub struct AnchorResultHash<'info> {
    // init_if_needed: creates on first upload, reuses the same account on correction.
    // This means the same course PDA is overwritten — old hash is gone, new hash is stored.
    // The old hash is preserved in the emitted ResultAnchored event log on-chain.
    #[account(
        init_if_needed,
        payer = authority,
        space = ResultAnchorAccount::SIZE,
        seeds = [
            ANCHOR_SEED,
            institution_id.as_bytes(),
            course_id.as_bytes(),
        ],
        bump
    )]
    pub anchor: Account<'info, ResultAnchorAccount>,

    #[account(
        mut,
        seeds = [
            INSTITUTION_SEED,
            institution_id.as_bytes(),
        ],
        bump = institution_record.bump,
        constraint = institution_record.authority == authority.key()
            @ SigilError::Unauthorized
    )]
    pub institution_record: Account<'info, InstitutionRecord>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VerifyResultHash<'info> {
    #[account(
        seeds = [
            ANCHOR_SEED,
            anchor.institution_id.as_bytes(),
            anchor.course_id.as_bytes(),
        ],
        bump = anchor.bump,
    )]
    pub anchor: Account<'info, ResultAnchorAccount>,
}

#[derive(Accounts)]
pub struct TransferAuthority<'info> {
    #[account(
        mut,
        seeds = [
            INSTITUTION_SEED,
            institution_record.institution_id.as_bytes(),
        ],
        bump = institution_record.bump,
    )]
    pub institution_record: Account<'info, InstitutionRecord>,

    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct UpdateBackupWallet<'info> {
    #[account(
        mut,
        seeds = [
            INSTITUTION_SEED,
            institution_record.institution_id.as_bytes(),
        ],
        bump = institution_record.bump,
        constraint = institution_record.authority == authority.key()
            @ SigilError::Unauthorized
    )]
    pub institution_record: Account<'info, InstitutionRecord>,

    pub authority: Signer<'info>,
}

// ─── On-chain Account Layouts ─────────────────────────────────────────────────

/// Stores per-institution metadata. One account per institution.
/// PDA: ["sigil_institution", institution_id]
#[account]
pub struct InstitutionRecord {
    pub authority:      Pubkey,   // 32
    pub backup_wallet:  Pubkey,   // 32
    pub institution_id: String,   // 4 + 64
    pub name:           String,   // 4 + 128
    pub anchor_count:   u64,      // 8
    pub registered_at:  i64,      // 8
    pub bump:           u8,       // 1
}

impl InstitutionRecord {
    pub fn size(institution_id: &str) -> usize {
        8       + // discriminator
        32      + // authority
        32      + // backup_wallet
        4 + institution_id.len().min(MAX_INSTITUTION_ID_LEN) +
        4 + 128 + // name (max)
        8       + // anchor_count
        8       + // registered_at
        1         // bump
    }
}

/// Stores the hash anchor for one course. One account per course per institution.
/// PDA: ["sigil_anchor", institution_id, course_id]
///
/// On correction (re-upload), this same account is reused:
/// anchor_count increments, is_correction = true, old hash is overwritten.
/// The previous hash is always recoverable from the on-chain event log.
#[account]
pub struct ResultAnchorAccount {
    pub authority:           Pubkey,    // 32
    pub result_hash:         [u8; 32],  // 32
    pub institution_id:      String,    // 4 + 64
    pub course_id:           String,    // 4 + 64
    pub verification_string: String,    // 4 + 128
    pub timestamp:           i64,       // 8
    pub slot:                u64,       // 8
    pub is_correction:       bool,      // 1
    pub anchor_count:        u8,        // 1  (how many times this course has been anchored)
    pub bump:                u8,        // 1
}

impl ResultAnchorAccount {
    pub const SIZE: usize =
        8       + // discriminator
        32      + // authority
        32      + // result_hash
        4 + 64  + // institution_id
        4 + 64  + // course_id
        4 + 128 + // verification_string
        8       + // timestamp
        8       + // slot
        1       + // is_correction
        1       + // anchor_count
        1;        // bump
}

// ─── Events ───────────────────────────────────────────────────────────────────

#[event]
pub struct InstitutionRegistered {
    pub institution_id: String,
    pub authority:      Pubkey,
    pub registered_at:  i64,
}

#[event]
pub struct ResultAnchored {
    pub institution_id:      String,
    pub course_id:           String,
    pub result_hash:         [u8; 32],
    pub verification_string: String,
    pub timestamp:           i64,
    pub slot:                u64,
    pub authority:           Pubkey,
    pub is_correction:       bool,
    pub anchor_count:        u8,
}

#[event]
pub struct VerificationResult {
    pub institution_id: String,
    pub course_id:      String,
    pub provided_hash:  [u8; 32],
    pub stored_hash:    [u8; 32],
    pub matches:        bool,
    pub timestamp:      i64,       // when the original was anchored
    pub verified_at:    i64,       // when this verification ran
}

#[event]
pub struct AuthorityTransferred {
    pub institution_id: String,
    pub old_authority:  Pubkey,
    pub new_authority:  Pubkey,
    pub transferred_at: i64,
}

#[event]
pub struct BackupWalletUpdated {
    pub institution_id:   String,
    pub new_backup_wallet: Pubkey,
    pub updated_at:       i64,
}

// ─── Errors ───────────────────────────────────────────────────────────────────

#[error_code]
pub enum SigilError {
    #[msg("Provided string exceeds maximum allowed length")]
    StringTooLong,

    #[msg("String cannot be empty")]
    EmptyString,

    #[msg("Result hash cannot be all zeros")]
    InvalidHash,

    #[msg("Hash does not match stored value — document may have been tampered with")]
    HashMismatch,

    #[msg("Caller is not authorized to perform this action")]
    Unauthorized,

    #[msg("Institution is already registered with this ID")]
    AlreadyRegistered,
}
