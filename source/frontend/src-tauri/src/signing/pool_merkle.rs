#[cfg(test)]
#[path = "pool_merkle/tests.rs"]
mod tests;

use alloy_primitives::{B256, U256};

use super::pool_field::{BN254_ORDER, hash};

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("The pool's Merkle data does not match the verified root.")]
pub(crate) struct MerkleError;

/// LeanIMT skips missing siblings instead of hashing against zero. The index therefore encodes
/// directions of actual hashes, not the leaf's position in the full list.
pub(crate) struct Path<const MAX: usize> {
    pub index: u32,
    pub depth: usize,
    pub siblings: [B256; MAX],
}

impl<const MAX: usize> Path<MAX> {
    pub(crate) fn from_leaves(
        mut level: Vec<B256>,
        leaf: B256,
        root: B256,
    ) -> Result<Self, MerkleError> {
        validate_leaves::<MAX>(&level)?;
        let mut matches = level.iter().enumerate().filter(|(_, node)| **node == leaf);
        let (mut position, _) = matches.next().ok_or(MerkleError)?;
        if matches.next().is_some() {
            return Err(MerkleError);
        }

        let mut path = Self {
            index: 0,
            depth: 0,
            siblings: [B256::ZERO; MAX],
        };
        while level.len() > 1 {
            if let Some(sibling) = level.get(position ^ 1) {
                path.siblings[path.depth] = *sibling;
                path.index |= ((position & 1) as u32) << path.depth;
                path.depth += 1;
            }
            next_level(&mut level)?;
            position >>= 1;
        }
        if level[0] != root {
            return Err(MerkleError);
        }
        Ok(path)
    }

    pub(crate) fn check(&self, leaf: B256, root: B256) -> Result<(), MerkleError> {
        if MAX > 31
            || self.depth > MAX
            || self.index >> self.depth != 0
            || !valid(&leaf)
            || self.siblings[self.depth..]
                .iter()
                .any(|word| !word.is_zero())
        {
            return Err(MerkleError);
        }
        let mut node = leaf;
        for (depth, sibling) in self.siblings[..self.depth].iter().enumerate() {
            if !valid(sibling) {
                return Err(MerkleError);
            }
            node = if (self.index >> depth) & 1 == 0 {
                combine(&node, sibling)?
            } else {
                combine(sibling, &node)?
            };
        }
        if node != root {
            return Err(MerkleError);
        }
        Ok(())
    }
}

pub(crate) fn verify_leaves<const MAX: usize>(
    mut leaves: Vec<B256>,
    root: B256,
) -> Result<(), MerkleError> {
    validate_leaves::<MAX>(&leaves)?;
    while leaves.len() > 1 {
        next_level(&mut leaves)?;
    }
    if leaves[0] != root {
        return Err(MerkleError);
    }
    Ok(())
}

fn validate_leaves<const MAX: usize>(leaves: &[B256]) -> Result<(), MerkleError> {
    if MAX > 31
        || leaves.is_empty()
        || leaves.len() > (1 << MAX)
        || leaves.iter().any(|node| !valid(node))
    {
        return Err(MerkleError);
    }
    Ok(())
}

fn next_level(level: &mut Vec<B256>) -> Result<(), MerkleError> {
    for parent in 0..level.len().div_ceil(2) {
        let left = level[parent * 2];
        level[parent] = match level.get(parent * 2 + 1) {
            Some(right) => combine(&left, right)?,
            None => left,
        };
    }
    level.truncate(level.len().div_ceil(2));
    Ok(())
}

fn valid(word: &B256) -> bool {
    !word.is_zero() && U256::from_be_bytes(word.0) < BN254_ORDER
}

fn combine(left: &B256, right: &B256) -> Result<B256, MerkleError> {
    hash(&[left.as_slice(), right.as_slice()]).map_err(|_| MerkleError)
}
