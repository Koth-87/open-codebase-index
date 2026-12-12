use crate::{hasher::xxhash_file, SearchResult};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use usearch::{new_index, Index, IndexOptions, MetricKind, ScalarKind};
use xxhash_rust::xxh3::Xxh3;

// The usearch loader accepts trailing bytes. Embedding the metadata digest here
// makes the vector artifact carry the other half of the publication binding.
const METADATA_BINDING_PREFIX: &[u8] = b"\nOCBI_METADATA_XXH3:";
const METADATA_BINDING_SUFFIX: &[u8] = b"\n";

#[derive(Serialize, Deserialize, Default)]
struct StoredMetadata {
    id_to_key: HashMap<u64, String>,
    key_to_id: HashMap<String, u64>,
    metadata: HashMap<String, String>,
    next_id: u64,
    // usearch `remove` can hang (upstream issue #79), so retired nodes stay in
    // the native index as search-traversable tombstones. The count is skipped
    // while zero so legacy metadata and its fingerprint remain valid.
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    retired: usize,
    #[serde(default)]
    vector_fingerprint: Option<String>,
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

pub struct VectorStoreInner {
    index: Index,
    index_path: PathBuf,
    metadata_path: PathBuf,
    stored: StoredMetadata,
    dimensions: usize,
    // Test-only seam for proving that a failure after a partial copy leaves the
    // live graph untouched. Never compiled into release builds.
    #[cfg(test)]
    fail_compaction_after: Option<usize>,
}

fn create_vector_index(dimensions: usize) -> Result<Index> {
    let options = IndexOptions {
        dimensions,
        metric: MetricKind::Cos,
        quantization: ScalarKind::F16,
        connectivity: 16,
        expansion_add: 128,
        expansion_search: 64,
        multi: false,
    };
    Ok(new_index(&options)?)
}

impl VectorStoreInner {
    fn update_fingerprint_bytes(hasher: &mut Xxh3, value: &[u8]) {
        hasher.update(&(value.len() as u64).to_le_bytes());
        hasher.update(value);
    }

    fn metadata_binding(stored: &StoredMetadata) -> String {
        let mut hasher = Xxh3::new();

        let mut id_to_key: Vec<_> = stored.id_to_key.iter().collect();
        id_to_key.sort_unstable_by_key(|(id, _)| **id);
        Self::update_fingerprint_bytes(&mut hasher, b"id_to_key");
        hasher.update(&(id_to_key.len() as u64).to_le_bytes());
        for (id, key) in id_to_key {
            hasher.update(&id.to_le_bytes());
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
        }

        let mut key_to_id: Vec<_> = stored.key_to_id.iter().collect();
        key_to_id.sort_unstable_by_key(|(key, _)| *key);
        Self::update_fingerprint_bytes(&mut hasher, b"key_to_id");
        hasher.update(&(key_to_id.len() as u64).to_le_bytes());
        for (key, id) in key_to_id {
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            hasher.update(&id.to_le_bytes());
        }

        let mut metadata: Vec<_> = stored.metadata.iter().collect();
        metadata.sort_unstable_by_key(|(key, _)| *key);
        Self::update_fingerprint_bytes(&mut hasher, b"metadata");
        hasher.update(&(metadata.len() as u64).to_le_bytes());
        for (key, value) in metadata {
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            Self::update_fingerprint_bytes(&mut hasher, value.as_bytes());
        }

        Self::update_fingerprint_bytes(&mut hasher, b"next_id");
        hasher.update(&stored.next_id.to_le_bytes());

        // Omit zero so fingerprints published before logical retirement existed
        // keep verifying against the same binding.
        if stored.retired != 0 {
            Self::update_fingerprint_bytes(&mut hasher, b"retired");
            hasher.update(&(stored.retired as u64).to_le_bytes());
        }

        format!("{:016x}", hasher.digest())
    }

    fn append_metadata_binding(index_path: &Path, binding: &str) -> Result<()> {
        let mut index_file = fs::OpenOptions::new().append(true).open(index_path)?;
        index_file.write_all(METADATA_BINDING_PREFIX)?;
        index_file.write_all(binding.as_bytes())?;
        index_file.write_all(METADATA_BINDING_SUFFIX)?;
        Ok(())
    }

    fn verify_metadata_binding(index_path: &Path, stored: &StoredMetadata) -> Result<()> {
        let binding = Self::metadata_binding(stored);
        let expected = [
            METADATA_BINDING_PREFIX,
            binding.as_bytes(),
            METADATA_BINDING_SUFFIX,
        ]
        .concat();
        let mut index_file = fs::File::open(index_path)?;
        if index_file.metadata()?.len() < expected.len() as u64 {
            return Err(anyhow!(
                "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication"
            ));
        }
        index_file.seek(SeekFrom::End(-(expected.len() as i64)))?;
        let mut actual = vec![0; expected.len()];
        index_file.read_exact(&mut actual)?;
        if actual != expected {
            return Err(anyhow!(
                "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication"
            ));
        }
        Ok(())
    }

    pub fn new(index_path: PathBuf, dimensions: usize) -> Result<Self> {
        let index = create_vector_index(dimensions)?;

        let metadata_path = index_path.with_extension("meta.json");

        let store = Self {
            index,
            index_path,
            metadata_path,
            stored: StoredMetadata::default(),
            dimensions,
            #[cfg(test)]
            fail_compaction_after: None,
        };

        Ok(store)
    }

    pub fn add(&mut self, key: &str, vector: &[f32], metadata: &str) -> Result<()> {
        if vector.len() != self.dimensions {
            return Err(anyhow!(
                "Vector dimension mismatch: expected {}, got {}",
                self.dimensions,
                vector.len()
            ));
        }

        if self.index.capacity() <= self.index.size() {
            let new_capacity = std::cmp::max(self.index.capacity() * 2, 1024);
            self.index.reserve(new_capacity)?;
        }

        let previous = self.stored.key_to_id.get(key).copied().map(|id| {
            let previous_metadata = self.stored.metadata.get(key).cloned().unwrap_or_default();
            (id, previous_metadata)
        });
        if let Some((previous_id, _)) = previous.as_ref() {
            self.retire_active(*previous_id);
        }

        let id = self.stored.next_id;
        self.stored.next_id += 1;

        if let Err(error) = self.index.add(id, vector) {
            if let Some((previous_id, previous_metadata)) = previous {
                self.restore_active(previous_id, key, previous_metadata);
            }
            return Err(error.into());
        }

        self.stored.id_to_key.insert(id, key.to_string());
        self.stored.key_to_id.insert(key.to_string(), id);
        self.stored
            .metadata
            .insert(key.to_string(), metadata.to_string());

        Ok(())
    }

    pub fn add_batch(
        &mut self,
        keys: &[String],
        vectors: &[Vec<f32>],
        metadata: &[String],
    ) -> Result<()> {
        if keys.len() != vectors.len() || keys.len() != metadata.len() {
            return Err(anyhow!("Mismatched batch sizes"));
        }

        let batch_size = keys.len();
        if batch_size == 0 {
            return Ok(());
        }

        let mut duplicate_keys = HashSet::new();
        let mut unique_keys = HashSet::with_capacity(batch_size);
        for key in keys {
            if !unique_keys.insert(key.as_str()) {
                duplicate_keys.insert(key.as_str());
            }
        }
        if !duplicate_keys.is_empty() {
            let mut duplicate_keys = duplicate_keys.into_iter().collect::<Vec<_>>();
            duplicate_keys.sort_unstable();
            return Err(anyhow!(
                "Duplicate vector store keys in batch: {}",
                duplicate_keys.join(", ")
            ));
        }

        for (i, vector) in vectors.iter().enumerate() {
            if vector.len() != self.dimensions {
                return Err(anyhow!(
                    "Vector {} dimension mismatch: expected {}, got {}",
                    i,
                    self.dimensions,
                    vector.len()
                ));
            }
        }

        let mut replaced: HashMap<String, (u64, String)> = HashMap::new();
        for key in keys {
            if let Some(id) = self.stored.key_to_id.get(key).copied() {
                let previous_metadata = self.stored.metadata.get(key).cloned().unwrap_or_default();
                replaced.insert(key.clone(), (id, previous_metadata));
            }
        }

        let needed_capacity = self.index.size() + batch_size;
        if self.index.capacity() < needed_capacity {
            let new_capacity = std::cmp::max(self.index.capacity() * 2, needed_capacity);
            self.index.reserve(new_capacity)?;
        }

        for (id, _) in replaced.values() {
            self.retire_active(*id);
        }

        let start_id = self.stored.next_id;
        let mut succeeded = vec![true; batch_size];
        let mut failure_count = 0usize;

        for (i, vector) in vectors.iter().enumerate() {
            let id = start_id + i as u64;
            if self.index.add(id, vector).is_err() {
                succeeded[i] = false;
                failure_count += 1;
            }
        }

        for (i, key) in keys.iter().enumerate() {
            if !succeeded[i] {
                // A failed replacement gives the old node back its active
                // mapping; the node was never natively removed.
                if let Some((previous_id, previous_metadata)) = replaced.remove(key) {
                    self.restore_active(previous_id, key, previous_metadata);
                }
                continue;
            }

            let id = start_id + i as u64;
            self.stored.id_to_key.insert(id, key.clone());
            self.stored.key_to_id.insert(key.clone(), id);
            self.stored
                .metadata
                .insert(key.clone(), metadata[i].clone());
            replaced.remove(key);
        }
        // Advance past every attempted slot so IDs stay monotonic even when a
        // batch partially fails and leaves gaps.
        self.stored.next_id = start_id + batch_size as u64;

        if failure_count > 0 {
            return Err(anyhow!("Failed to add {} vectors to index", failure_count));
        }

        Ok(())
    }

    pub fn search(&self, query_vector: &[f32], limit: usize) -> Result<Vec<SearchResult>> {
        self.search_with_allowed_keys(query_vector, limit, None)
    }

    pub fn search_filtered(
        &self,
        query_vector: &[f32],
        limit: usize,
        allowed_keys: &[String],
    ) -> Result<Vec<SearchResult>> {
        let allowed_ids = allowed_keys
            .iter()
            .filter_map(|key| self.stored.key_to_id.get(key).copied())
            .collect::<HashSet<_>>();
        if allowed_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        self.search_with_allowed_keys(query_vector, limit, Some(&allowed_ids))
    }

    pub fn matches(&self, expected: &Self) -> Result<bool> {
        if self.dimensions != expected.dimensions
            || self.stored.key_to_id != expected.stored.key_to_id
            || self.stored.metadata != expected.stored.metadata
            || self.index.size() != expected.index.size()
        {
            return Ok(false);
        }
        let mut actual_vector = vec![0.0_f32; self.dimensions];
        let mut expected_vector = vec![0.0_f32; self.dimensions];
        for &id in self.stored.key_to_id.values() {
            if self.index.get(id, &mut actual_vector)? != 1
                || expected.index.get(id, &mut expected_vector)? != 1
                || actual_vector != expected_vector
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    // Sharing an ANN graph cannot change an enrolled sibling's scoped results.
    // Score exactly over its membership, not over graph traversal candidates.
    pub fn search_scoped(
        &self,
        query: &[f64],
        limit: usize,
        keys: &[String],
    ) -> Result<Vec<SearchResult>> {
        if query.len() != self.dimensions {
            return Err(anyhow!("Invalid enrolled query dimensions"));
        }
        let query_norm = query.iter().map(|x| x * x).sum::<f64>().sqrt();
        if query_norm == 0.0 || !query_norm.is_finite() {
            return Err(anyhow!("Invalid enrolled query vector"));
        }
        let mut vector = vec![0.0_f32; self.dimensions];
        let mut scored = Vec::with_capacity(keys.len());
        for key in keys {
            let id = self
                .stored
                .key_to_id
                .get(key)
                .ok_or_else(|| anyhow!("Unbound enrolled candidate"))?;
            if self.index.get(*id, &mut vector)? != 1 {
                return Err(anyhow!("Unbound enrolled vector"));
            }
            let (dot, squared_norm) = vector.iter().zip(query).fold(
                (0.0, 0.0),
                |(dot, squared_norm), (&value, query)| {
                    let value = f64::from(value);
                    (dot + query * value, squared_norm + value * value)
                },
            );
            let score = dot / (query_norm * squared_norm.sqrt());
            if !score.is_finite() {
                return Err(anyhow!("Invalid enrolled stored vector"));
            }
            scored.push((key, score));
        }
        let order =
            |a: &(&String, f64), b: &(&String, f64)| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0));
        if limit < scored.len() {
            scored.select_nth_unstable_by(limit, order);
            scored.truncate(limit);
        }
        scored.sort_unstable_by(order);
        Ok(scored
            .into_iter()
            .map(|(key, score)| SearchResult {
                id: key.clone(),
                score,
                metadata: self.stored.metadata[key].clone(),
            })
            .collect())
    }

    fn search_with_allowed_keys(
        &self,
        query_vector: &[f32],
        limit: usize,
        allowed_ids: Option<&HashSet<u64>>,
    ) -> Result<Vec<SearchResult>> {
        if query_vector.len() != self.dimensions {
            return Err(anyhow!(
                "Query vector dimension mismatch: expected {}, got {}",
                self.dimensions,
                query_vector.len()
            ));
        }

        // Retired nodes remain in the native graph, so an unfiltered search can
        // spend result slots on tombstones. Filter by the active mapping whenever
        // retirement exists, and keep allowed-key filtering intact alongside it.
        let has_tombstones = self.stored.retired > 0;
        let results = if has_tombstones {
            let active_ids = &self.stored.id_to_key;
            match allowed_ids {
                Some(ids) => self.index.filtered_search(query_vector, limit, |id| {
                    active_ids.contains_key(&id) && ids.contains(&id)
                })?,
                None => self
                    .index
                    .filtered_search(query_vector, limit, |id| active_ids.contains_key(&id))?,
            }
        } else {
            match allowed_ids {
                Some(ids) => self
                    .index
                    .filtered_search(query_vector, limit, |id| ids.contains(&id))?,
                None => self.index.search(query_vector, limit)?,
            }
        };

        let mut search_results = Vec::with_capacity(results.keys.len());

        for (i, &id) in results.keys.iter().enumerate() {
            if let Some(key) = self.stored.id_to_key.get(&id) {
                let metadata = self.stored.metadata.get(key).cloned().unwrap_or_default();

                let score = 1.0 - results.distances[i] as f64;

                search_results.push(SearchResult {
                    id: key.clone(),
                    score,
                    metadata,
                });
            }
        }

        Ok(search_results)
    }

    /// Removes the active mapping without touching the native index. The node
    /// stays searchable only through the graph; callers filter it out by ID.
    pub fn remove(&mut self, key: &str) -> Result<bool> {
        if let Some(&id) = self.stored.key_to_id.get(key) {
            self.retire_active(id);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn retire_active(&mut self, id: u64) {
        if let Some(key) = self.stored.id_to_key.remove(&id) {
            self.stored.key_to_id.remove(&key);
            self.stored.metadata.remove(&key);
            self.stored.retired += 1;
        }
    }

    fn restore_active(&mut self, id: u64, key: &str, metadata: String) {
        self.stored.id_to_key.insert(id, key.to_string());
        self.stored.key_to_id.insert(key.to_string(), id);
        self.stored.metadata.insert(key.to_string(), metadata);
        self.stored.retired = self.stored.retired.saturating_sub(1);
    }

    pub fn save(&mut self) -> Result<()> {
        self.save_with_observation(|| Ok(()))
    }

    pub fn save_with_observation(
        &mut self,
        vector_written: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let index_path = self.index_path.clone();
        let metadata_path = self.metadata_path.clone();
        self.save_to_observed(&index_path, &metadata_path, vector_written)
    }

    pub fn save_to(&mut self, index_path: &Path, metadata_path: &Path) -> Result<()> {
        self.save_to_observed(index_path, metadata_path, || Ok(()))
    }

    fn save_to_observed(
        &mut self,
        index_path: &Path,
        metadata_path: &Path,
        vector_written: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        self.validate_structure()?;
        self.stored.vector_fingerprint = None;

        if let Some(parent) = index_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        if let Some(parent) = metadata_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let index_path_str = index_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", index_path))?;
        self.index.save(index_path_str)?;
        let metadata_binding = Self::metadata_binding(&self.stored);
        Self::append_metadata_binding(index_path, &metadata_binding)?;
        vector_written()?;
        let fingerprint = xxhash_file(index_path_str)?;

        self.stored.vector_fingerprint = Some(fingerprint);
        let publication = (|| -> Result<()> {
            let metadata_json = serde_json::to_string(&self.stored)?;
            fs::write(metadata_path, metadata_json)?;
            Ok(())
        })();
        if let Err(error) = publication {
            self.stored.vector_fingerprint = None;
            return Err(error);
        }

        Ok(())
    }

    pub fn load(&mut self) -> Result<()> {
        self.load_with_fingerprint_requirement(false)
    }

    pub fn load_strict(&mut self) -> Result<()> {
        self.load_with_fingerprint_requirement(true)
    }

    fn load_with_fingerprint_requirement(&mut self, require_fingerprint: bool) -> Result<()> {
        let index_exists = self.index_path.exists();
        let metadata_exists = self.metadata_path.exists();
        if index_exists != metadata_exists {
            return Err(anyhow!(
                "Incomplete vector publication: vectors and vectors.meta.json must both exist"
            ));
        }
        if !index_exists {
            if require_fingerprint {
                return Err(anyhow!(
                    "Missing vector fingerprint: a leased writer must publish this legacy vector pair before readers can load it"
                ));
            }
            self.index = create_vector_index(self.dimensions)?;
            self.stored = StoredMetadata::default();
            return Ok(());
        }

        let metadata_json = Some(fs::read_to_string(&self.metadata_path)?);
        let stored: StoredMetadata = metadata_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();

        // Structural validation cannot prove that an unfingerprinted legacy pair is
        // semantically matched. A leased writer may only establish a new baseline,
        // while readers require an existing fingerprint.
        if stored.vector_fingerprint.is_none() && require_fingerprint {
            return Err(anyhow!(
                "Missing vector fingerprint: a leased writer must publish this legacy vector pair before readers can load it"
            ));
        }

        let index_path_str = self
            .index_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", self.index_path))?;
        let vector_fingerprint_before = xxhash_file(index_path_str)?;
        if let Some(expected) = stored.vector_fingerprint.as_deref() {
            Self::verify_metadata_binding(&self.index_path, &stored)?;
            if vector_fingerprint_before != expected {
                return Err(anyhow!(
                    "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication"
                ));
            }
        }

        let index = create_vector_index(self.dimensions)?;
        index.load(index_path_str)?;

        let vector_fingerprint_after = xxhash_file(index_path_str)?;
        if vector_fingerprint_before != vector_fingerprint_after {
            return Err(anyhow!(
                "Vector publication changed while it was being loaded; retry after the active writer finishes"
            ));
        }
        if let Some(metadata_before) = metadata_json.as_deref() {
            let metadata_after = fs::read_to_string(&self.metadata_path)?;
            if metadata_after != metadata_before {
                return Err(anyhow!(
                    "Vector metadata changed while it was being loaded; retry after the active writer finishes"
                ));
            }
        }

        Self::validate_structure_parts(&index, &stored)?;
        self.index = index;
        self.stored = stored;

        Ok(())
    }

    fn validate_structure(&self) -> Result<()> {
        Self::validate_structure_parts(&self.index, &self.stored)
    }

    fn validate_structure_parts(index: &Index, stored: &StoredMetadata) -> Result<()> {
        let vector_count = index.size();
        let id_count = stored.id_to_key.len();
        let key_count = stored.key_to_id.len();
        let metadata_count = stored.metadata.len();
        if id_count != key_count || key_count != metadata_count {
            return Err(anyhow!(
                "Vector store structure mismatch: vectors={}, ids={}, keys={}, metadata={}",
                vector_count,
                id_count,
                key_count,
                metadata_count
            ));
        }

        // Retired nodes remain in the native graph, so the native count must be
        // exactly the active mapping plus the persisted tombstone count.
        let expected_vector_count = id_count + stored.retired;
        if vector_count != expected_vector_count {
            return Err(anyhow!(
                "Vector store structure mismatch: vectors={}, active ids={}, retired={}",
                vector_count,
                id_count,
                stored.retired
            ));
        }

        for (&id, key) in &stored.id_to_key {
            if stored.key_to_id.get(key) != Some(&id) {
                return Err(anyhow!(
                    "Vector store structure mismatch: key '{}' does not map back to ID {}",
                    key,
                    id
                ));
            }
            if !index.contains(id) {
                return Err(anyhow!(
                    "Vector store structure mismatch: vector ID {} is missing from the index",
                    id
                ));
            }
            if !stored.metadata.contains_key(key) {
                return Err(anyhow!(
                    "Vector store structure mismatch: metadata is missing for key '{}'",
                    key
                ));
            }
        }

        if let Some(max_id) = stored.id_to_key.keys().max() {
            if stored.next_id <= *max_id {
                return Err(anyhow!(
                    "Vector store structure mismatch: next ID {} is not greater than persisted ID {}",
                    stored.next_id,
                    max_id
                ));
            }
        }

        // Every active or retired node owns a distinct ID below next_id, so a
        // removed tail can never cause the allocator to move backwards.
        let assigned_count = (id_count + stored.retired) as u64;
        if stored.next_id < assigned_count {
            return Err(anyhow!(
                "Vector store structure mismatch: next ID {} is not beyond {} active and retired IDs",
                stored.next_id,
                assigned_count
            ));
        }

        Ok(())
    }

    pub fn has_fingerprint(&self) -> bool {
        self.stored.vector_fingerprint.is_some()
    }

    pub fn count(&self) -> usize {
        self.stored.key_to_id.len()
    }

    pub fn retired_count(&self) -> usize {
        self.stored.retired
    }

    /// Fraction of native nodes that are retired tombstones. Bounded to [0, 1]:
    /// a fully retired graph reports 1.0 and an empty graph reports 0.0.
    pub fn retired_ratio(&self) -> f64 {
        let total = self.stored.id_to_key.len() + self.stored.retired;
        if total == 0 {
            0.0
        } else {
            self.stored.retired as f64 / total as f64
        }
    }

    /// Rebuilds the native graph from the active mappings, dropping tombstones.
    ///
    /// This is an explicit maintenance primitive: the store never compacts on
    /// its own. It is all-or-nothing. A replacement index is built and verified
    /// locally, and the live index plus `retired` are only swapped once every
    /// active vector has been copied. Any failure returns an error while the
    /// current graph, active mappings, and tombstone count stay unchanged, so
    /// the caller can safely abort publication and keep the previous pair.
    ///
    /// Active IDs and `next_id` are preserved, so the allocator never moves
    /// backwards and previously published keys keep their identity.
    pub fn compact(&mut self) -> Result<usize> {
        self.validate_structure()?;
        let removed = self.stored.retired;
        if removed == 0 {
            return Ok(0);
        }

        let active_count = self.stored.id_to_key.len();
        let rebuilt = create_vector_index(self.dimensions)?;
        if active_count > 0 {
            rebuilt.reserve(active_count)?;

            let mut active_ids: Vec<u64> = self.stored.id_to_key.keys().copied().collect();
            active_ids.sort_unstable();

            // One buffer for every copy: `get` overwrites it before each add.
            let mut vector = vec![0f32; self.dimensions];
            #[cfg(test)]
            let mut copied = 0usize;
            for id in &active_ids {
                let found = self.index.get(*id, &mut vector).map_err(|error| {
                    anyhow!(
                        "Failed to read vector ID {} during compaction: {}",
                        id,
                        error
                    )
                })?;
                if found != 1 {
                    return Err(anyhow!(
                        "Cannot compact vector store: expected one vector for active ID {}, found {}",
                        id,
                        found
                    ));
                }
                rebuilt.add(*id, &vector).map_err(|error| {
                    anyhow!(
                        "Failed to rebuild vector ID {} during compaction: {}",
                        id,
                        error
                    )
                })?;
                #[cfg(test)]
                {
                    copied += 1;
                    if self.fail_compaction_after == Some(copied) {
                        return Err(anyhow!(
                            "injected compaction failure after {} copies",
                            copied
                        ));
                    }
                }
            }

            if rebuilt.size() != active_count {
                return Err(anyhow!(
                    "Cannot compact vector store: rebuilt {} nodes for {} active mappings",
                    rebuilt.size(),
                    active_count
                ));
            }
            for id in &active_ids {
                if !rebuilt.contains(*id) {
                    return Err(anyhow!(
                        "Cannot compact vector store: rebuilt index is missing active ID {}",
                        id
                    ));
                }
            }
        }

        // Only now is the previous publication replaced. The old index is
        // dropped after the swap; no partial graph is ever published.
        self.index = rebuilt;
        self.stored.retired = 0;
        Ok(removed)
    }

    pub fn clear(&mut self) -> Result<()> {
        self.index = create_vector_index(self.dimensions)?;
        self.stored = StoredMetadata::default();

        if self.index_path.exists() {
            fs::remove_file(&self.index_path)?;
        }
        if self.metadata_path.exists() {
            fs::remove_file(&self.metadata_path)?;
        }

        Ok(())
    }

    pub fn get_all_keys(&self) -> Vec<String> {
        self.stored.key_to_id.keys().cloned().collect()
    }

    pub fn get_all_metadata(&self) -> Vec<(String, String)> {
        self.stored
            .metadata
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    /// Get metadata for a single key. O(1) lookup.
    pub fn get_metadata(&self, key: &str) -> Option<String> {
        self.stored.metadata.get(key).cloned()
    }

    /// Get metadata for multiple keys. More efficient than calling get_metadata in a loop
    /// when you need metadata for many specific keys (avoids cloning unused entries).
    pub fn get_metadata_batch(&self, keys: &[String]) -> Vec<(String, String)> {
        keys.iter()
            .filter_map(|k| self.stored.metadata.get(k).map(|v| (k.clone(), v.clone())))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use xxhash_rust::xxh3::Xxh3;

    fn legacy_metadata_binding(stored: &StoredMetadata) -> String {
        let mut hasher = Xxh3::new();

        let mut id_to_key: Vec<_> = stored.id_to_key.iter().collect();
        id_to_key.sort_unstable_by_key(|(id, _)| **id);
        VectorStoreInner::update_fingerprint_bytes(&mut hasher, b"id_to_key");
        hasher.update(&(id_to_key.len() as u64).to_le_bytes());
        for (id, key) in id_to_key {
            hasher.update(&id.to_le_bytes());
            VectorStoreInner::update_fingerprint_bytes(&mut hasher, key.as_bytes());
        }

        let mut key_to_id: Vec<_> = stored.key_to_id.iter().collect();
        key_to_id.sort_unstable_by_key(|(key, _)| *key);
        VectorStoreInner::update_fingerprint_bytes(&mut hasher, b"key_to_id");
        hasher.update(&(key_to_id.len() as u64).to_le_bytes());
        for (key, id) in key_to_id {
            VectorStoreInner::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            hasher.update(&id.to_le_bytes());
        }

        let mut metadata: Vec<_> = stored.metadata.iter().collect();
        metadata.sort_unstable_by_key(|(key, _)| *key);
        VectorStoreInner::update_fingerprint_bytes(&mut hasher, b"metadata");
        hasher.update(&(metadata.len() as u64).to_le_bytes());
        for (key, value) in metadata {
            VectorStoreInner::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            VectorStoreInner::update_fingerprint_bytes(&mut hasher, value.as_bytes());
        }

        VectorStoreInner::update_fingerprint_bytes(&mut hasher, b"next_id");
        hasher.update(&stored.next_id.to_le_bytes());
        format!("{:016x}", hasher.digest())
    }

    #[test]
    fn test_vector_store_basic() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");

        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        assert_eq!(store.retired_ratio(), 0.0);

        store
            .add("vec1", &[1.0, 0.0, 0.0], r#"{"file": "a.ts"}"#)
            .unwrap();
        store
            .add("vec2", &[0.0, 1.0, 0.0], r#"{"file": "b.ts"}"#)
            .unwrap();
        store
            .add("vec3", &[0.0, 0.0, 1.0], r#"{"file": "c.ts"}"#)
            .unwrap();

        assert_eq!(store.count(), 3);

        let results = store.search(&[1.0, 0.0, 0.0], 2).unwrap();
        assert!(!results.is_empty());
        assert_eq!(results[0].id, "vec1");
    }

    #[test]
    fn test_vector_store_filtered_search() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("closest", &[1.0, 0.0, 0.0], "meta1").unwrap();
        store.add("allowed", &[0.0, 1.0, 0.0], "meta2").unwrap();

        let results = store
            .search_filtered(&[1.0, 0.0, 0.0], 1, &["allowed".to_string()])
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "allowed");
        assert!(store
            .search_filtered(&[1.0, 0.0, 0.0], 1, &[])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_vector_store_persistence() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");

        {
            let mut store = VectorStoreInner::new(index_path.clone(), 3).unwrap();
            store
                .add("vec1", &[1.0, 0.0, 0.0], r#"{"file": "a.ts"}"#)
                .unwrap();
            store.save().unwrap();
        }

        {
            let mut store = VectorStoreInner::new(index_path, 3).unwrap();
            store.load().unwrap();
            assert_eq!(store.count(), 1);
        }
    }

    #[test]
    fn test_remove_retires_without_native_delete() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b").unwrap();
        store.add("c", &[0.0, 0.0, 1.0], "meta-c").unwrap();

        assert!(store.remove("a").unwrap());
        assert!(!store.remove("missing").unwrap());

        assert_eq!(store.count(), 2);
        assert_eq!(store.retired_count(), 1);
        assert_eq!(store.index.size(), 3);
        assert!(store.get_metadata("a").is_none());

        let results = store.search(&[1.0, 0.0, 0.0], 3).unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|result| result.id != "a"));

        let filtered = store
            .search_filtered(&[1.0, 0.0, 0.0], 2, &["b".to_string()])
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "b");

        assert!(store
            .search_filtered(&[1.0, 0.0, 0.0], 2, &["a".to_string()])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_removed_tail_readd_uses_fresh_monotonic_id_and_reloads() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path.clone(), 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b-old").unwrap();
        let removed_id = *store.stored.key_to_id.get("b").unwrap();

        assert!(store.remove("b").unwrap());
        assert_eq!(store.count(), 1);
        assert_eq!(store.retired_count(), 1);

        store.add("b", &[0.0, 1.0, 0.0], "meta-b-new").unwrap();
        let readded_id = *store.stored.key_to_id.get("b").unwrap();
        assert!(readded_id > removed_id);
        assert_eq!(store.count(), 2);
        assert_eq!(store.retired_count(), 1);
        assert_eq!(store.index.size(), 3);
        assert_eq!(store.get_metadata("b").as_deref(), Some("meta-b-new"));

        let results = store.search(&[0.0, 1.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "b");
        assert_eq!(results[0].metadata, "meta-b-new");

        store.save().unwrap();

        let mut reloaded = VectorStoreInner::new(index_path, 3).unwrap();
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), 2);
        assert_eq!(reloaded.retired_count(), 1);
        assert_eq!(reloaded.index.size(), 3);

        let results = reloaded.search(&[0.0, 1.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "b");
        assert_eq!(results[0].metadata, "meta-b-new");
    }

    #[test]
    fn test_add_batch_overwrite_retires_old_node() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path.clone(), 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a-old").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b").unwrap();

        store
            .add_batch(
                &["a".to_string(), "c".to_string()],
                &[vec![0.0, 0.0, 1.0], vec![0.5, 0.5, 0.0]],
                &["meta-a-new".to_string(), "meta-c".to_string()],
            )
            .unwrap();

        assert_eq!(store.count(), 3);
        assert_eq!(store.retired_count(), 1);
        assert_eq!(store.index.size(), 4);
        assert_eq!(store.get_metadata("a").as_deref(), Some("meta-a-new"));

        let results = store.search(&[0.0, 0.0, 1.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "a");
        assert_eq!(results[0].metadata, "meta-a-new");

        let results = store.search(&[1.0, 0.0, 0.0], 4).unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(results.iter().filter(|result| result.id == "a").count(), 1);

        store.save().unwrap();

        let mut reloaded = VectorStoreInner::new(index_path, 3).unwrap();
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), 3);
        assert_eq!(reloaded.retired_count(), 1);
        assert_eq!(reloaded.index.size(), 4);
    }

    #[test]
    fn test_add_batch_partial_failure_restores_mapping_coherently() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a-old").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b").unwrap();

        // Force the first attempted ID to collide with an existing node so the
        // high-level wrapper rejects it, exercising a partial batch failure.
        store.stored.next_id = 1;

        let error = store
            .add_batch(
                &["a".to_string(), "c".to_string()],
                &[vec![1.0, 0.0, 0.0], vec![0.0, 0.0, 1.0]],
                &["meta-a-new".to_string(), "meta-c".to_string()],
            )
            .unwrap_err();
        assert!(error.to_string().contains("Failed to add 1 vectors"));

        assert_eq!(store.count(), 3);
        assert_eq!(store.retired_count(), 0);
        assert_eq!(store.index.size(), 3);
        assert_eq!(store.get_metadata("a").as_deref(), Some("meta-a-old"));
        assert_eq!(store.get_metadata("c").as_deref(), Some("meta-c"));

        let results = store.search(&[1.0, 0.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "a");
        assert_eq!(results[0].metadata, "meta-a-old");

        store.save().unwrap();
        let mut reloaded = VectorStoreInner::new(dir.path().join("test.usearch"), 3).unwrap();
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), 3);
        assert_eq!(reloaded.retired_count(), 0);
        assert_eq!(reloaded.index.size(), 3);
    }

    #[test]
    fn test_stored_metadata_legacy_retired_field() {
        let legacy_json = r#"{"id_to_key":{"1":"a"},"key_to_id":{"a":1},"metadata":{"a":"meta"},"next_id":2,"vector_fingerprint":null}"#;
        let mut stored: StoredMetadata = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(stored.retired, 0);

        let serialized = serde_json::to_string(&stored).unwrap();
        assert!(!serialized.contains("\"retired\""));

        // Zero retirement must leave the historical binding untouched.
        assert_eq!(
            VectorStoreInner::metadata_binding(&stored),
            legacy_metadata_binding(&stored)
        );

        stored.retired = 1;
        let serialized = serde_json::to_string(&stored).unwrap();
        assert!(serialized.contains("\"retired\":1"));
        assert_ne!(
            VectorStoreInner::metadata_binding(&stored),
            legacy_metadata_binding(&stored)
        );
    }

    fn deterministic_vector(dimensions: usize, seed: u64) -> Vec<f32> {
        let mut state = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let mut vector = vec![0f32; dimensions];
        for value in &mut vector {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            *value = ((state >> 40) as f32) / ((1u64 << 24) as f32) - 0.5;
        }
        normalized(vector)
    }

    fn normalized(mut vector: Vec<f32>) -> Vec<f32> {
        let norm = vector
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            .sqrt();
        if norm != 0.0 {
            for value in &mut vector {
                *value /= norm;
            }
        }
        vector
    }

    fn cosine_similarity(left: &[f32], right: &[f32]) -> f32 {
        let dot = left
            .iter()
            .zip(right)
            .map(|(left, right)| left * right)
            .sum::<f32>();
        let left_norm = left.iter().map(|value| value * value).sum::<f32>().sqrt();
        let right_norm = right.iter().map(|value| value * value).sum::<f32>().sqrt();
        if left_norm == 0.0 || right_norm == 0.0 {
            0.0
        } else {
            dot / (left_norm * right_norm)
        }
    }

    /// Reads the exact vector the native index stores for an active key. Using
    /// the stored (F16-quantized) values keeps the cosine ground truth fair.
    fn stored_vector(store: &VectorStoreInner, key: &str) -> Vec<f32> {
        let id = *store
            .stored
            .key_to_id
            .get(key)
            .unwrap_or_else(|| panic!("expected active key {key}"));
        let mut vector = vec![0f32; store.dimensions];
        let found = store.index.get(id, &mut vector).unwrap();
        assert_eq!(found, 1, "expected one stored vector for {key}");
        vector
    }

    fn exact_top_k(pool: &[(String, Vec<f32>)], query: &[f32], k: usize) -> HashSet<String> {
        let mut scored: Vec<(f32, &str)> = pool
            .iter()
            .map(|(key, vector)| (cosine_similarity(query, vector), key.as_str()))
            .collect();
        scored.sort_by(|left, right| {
            right
                .0
                .partial_cmp(&left.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| left.1.cmp(right.1))
        });
        scored
            .into_iter()
            .take(k)
            .map(|(_, key)| key.to_string())
            .collect()
    }

    fn measure_unfiltered_recall(
        store: &VectorStoreInner,
        queries: &[Vec<f32>],
        active_keys: &[String],
        k: usize,
    ) -> f64 {
        let pool: Vec<(String, Vec<f32>)> = active_keys
            .iter()
            .map(|key| (key.clone(), stored_vector(store, key)))
            .collect();
        let active: HashSet<String> = active_keys.iter().cloned().collect();
        let mut hits = 0usize;
        let mut total = 0usize;
        for query in queries {
            let expected = exact_top_k(&pool, query, k);
            let results = store.search(query, k).unwrap();
            for result in &results {
                assert!(
                    active.contains(&result.id),
                    "unfiltered search returned non-active ID {}",
                    result.id
                );
            }
            let returned: HashSet<String> = results
                .into_iter()
                .map(|result| result.id)
                .collect();
            hits += expected.intersection(&returned).count();
            total += expected.len();
        }
        assert!(total > 0, "recall measurement had no expected neighbors");
        hits as f64 / total as f64
    }

    fn measure_filtered_recall(
        store: &VectorStoreInner,
        queries: &[Vec<f32>],
        allowed_by_query: &[Vec<String>],
        k: usize,
    ) -> f64 {
        assert_eq!(queries.len(), allowed_by_query.len());
        let mut hits = 0usize;
        let mut total = 0usize;
        for (query, allowed) in queries.iter().zip(allowed_by_query) {
            let allowed_set: HashSet<String> = allowed.iter().cloned().collect();
            let pool: Vec<(String, Vec<f32>)> = allowed
                .iter()
                .map(|key| (key.clone(), stored_vector(store, key)))
                .collect();
            let expected = exact_top_k(&pool, query, k.min(pool.len()));
            let results = store.search_filtered(query, k, allowed).unwrap();
            for result in &results {
                assert!(
                    allowed_set.contains(&result.id),
                    "filtered search returned ID {} outside the allowed set",
                    result.id
                );
            }
            let returned: HashSet<String> = results
                .into_iter()
                .map(|result| result.id)
                .collect();
            hits += expected.intersection(&returned).count();
            total += expected.len();
        }
        assert!(total > 0, "filtered recall measurement had no expected neighbors");
        hits as f64 / total as f64
    }

    #[test]
    fn test_high_retirement_recall_at_k_before_and_after_compaction() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let dimensions = 32usize;
        let clusters = 16usize;
        let per_cluster = 64usize;
        let total = clusters * per_cluster;
        let k = 5usize;

        let mut store = VectorStoreInner::new(index_path.clone(), dimensions).unwrap();

        let mut keys = Vec::with_capacity(total);
        let mut vectors = Vec::with_capacity(total);
        let mut bases = Vec::with_capacity(clusters);
        for cluster in 0..clusters {
            let base = deterministic_vector(dimensions, 10_000 + cluster as u64);
            bases.push(base.clone());
            for member in 0..per_cluster {
                let index = cluster * per_cluster + member;
                keys.push(format!("c{cluster}m{member}"));
                let jitter = deterministic_vector(dimensions, index as u64 + 1);
                let vector = base
                    .iter()
                    .zip(&jitter)
                    .map(|(base, jitter)| base + 0.15 * jitter)
                    .collect();
                vectors.push(normalized(vector));
            }
        }
        let metadata: Vec<String> = (0..total).map(|_| "{}".to_string()).collect();
        store.add_batch(&keys, &vectors, &metadata).unwrap();
        assert_eq!(store.index.size(), total);

        // Retire 75% of the graph, keeping sixteen members in every cluster.
        let mut active_by_cluster: Vec<Vec<String>> = vec![Vec::new(); clusters];
        let mut active_keys = Vec::new();
        for cluster in 0..clusters {
            for member in 0..per_cluster {
                let index = cluster * per_cluster + member;
                let key = keys[index].clone();
                if member % 4 == 0 {
                    active_by_cluster[cluster].push(key.clone());
                    active_keys.push(key);
                } else {
                    assert!(store.remove(&keys[index]).unwrap());
                }
            }
        }
        let retired = total - active_keys.len();
        assert_eq!(store.count(), active_keys.len());
        assert_eq!(store.retired_count(), retired);
        assert_eq!(store.index.size(), total);
        assert!((store.retired_ratio() - 0.75).abs() < 1e-9);

        // Independent queries: four per cluster, derived from the cluster base
        // but distinct from every indexed member.
        let mut queries = Vec::new();
        let mut allowed_by_query = Vec::new();
        for cluster in 0..clusters {
            for query_index in 0..4 {
                let jitter =
                    deterministic_vector(dimensions, 900_000 + (cluster * 7 + query_index) as u64);
                let query = bases[cluster]
                    .iter()
                    .zip(&jitter)
                    .map(|(base, jitter)| base + 0.15 * jitter)
                    .collect();
                queries.push(normalized(query));
                allowed_by_query.push(active_by_cluster[cluster].clone());
            }
        }

        // Before compaction the native graph still contains every tombstone.
        let unfiltered_before = measure_unfiltered_recall(&store, &queries, &active_keys, k);
        let filtered_before = measure_filtered_recall(&store, &queries, &allowed_by_query, k);
        eprintln!(
            "recall@{k} at {:.0}% retirement before compaction: unfiltered={unfiltered_before:.3} filtered={filtered_before:.3}",
            store.retired_ratio() * 100.0
        );

        // Reload before compacting: retirement metadata and filtering must
        // survive a fresh load of the tombstoned graph.
        store.save().unwrap();
        let mut reloaded = VectorStoreInner::new(index_path.clone(), dimensions).unwrap();
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), active_keys.len());
        assert_eq!(reloaded.retired_count(), retired);
        assert_eq!(reloaded.index.size(), total);
        assert!((reloaded.retired_ratio() - 0.75).abs() < 1e-9);
        let unfiltered_reloaded = measure_unfiltered_recall(&reloaded, &queries, &active_keys, k);
        let filtered_reloaded = measure_filtered_recall(&reloaded, &queries, &allowed_by_query, k);
        eprintln!(
            "recall@{k} after reload before compaction: unfiltered={unfiltered_reloaded:.3} filtered={filtered_reloaded:.3}"
        );

        // After compaction the graph contains only active nodes.
        let dropped = reloaded.compact().unwrap();
        assert_eq!(dropped, retired);
        assert_eq!(reloaded.count(), active_keys.len());
        assert_eq!(reloaded.retired_count(), 0);
        assert_eq!(reloaded.retired_ratio(), 0.0);
        assert_eq!(reloaded.index.size(), active_keys.len());
        let unfiltered_compact = measure_unfiltered_recall(&reloaded, &queries, &active_keys, k);
        let filtered_compact = measure_filtered_recall(&reloaded, &queries, &allowed_by_query, k);
        eprintln!(
            "recall@{k} after compaction: unfiltered={unfiltered_compact:.3} filtered={filtered_compact:.3}"
        );

        // After a final reload the persisted compacted state must behave the same.
        reloaded.save().unwrap();
        let mut final_reload = VectorStoreInner::new(index_path, dimensions).unwrap();
        final_reload.load().unwrap();
        assert_eq!(final_reload.count(), active_keys.len());
        assert_eq!(final_reload.retired_count(), 0);
        assert_eq!(final_reload.index.size(), active_keys.len());
        let unfiltered_reload = measure_unfiltered_recall(&final_reload, &queries, &active_keys, k);
        let filtered_reload = measure_filtered_recall(&final_reload, &queries, &allowed_by_query, k);
        eprintln!(
            "recall@{k} after compaction and reload: unfiltered={unfiltered_reload:.3} filtered={filtered_reload:.3}"
        );

        // Measured floors, not ranking equality: rebuilding the graph may
        // reorder approximate neighbors, so require strong recall at every
        // phase and prove no retired or disallowed candidate leaks into results.
        for (phase, recall) in [
            ("unfiltered before compaction", unfiltered_before),
            ("filtered before compaction", filtered_before),
            ("unfiltered reloaded before compaction", unfiltered_reloaded),
            ("filtered reloaded before compaction", filtered_reloaded),
            ("unfiltered after compaction", unfiltered_compact),
            ("filtered after compaction", filtered_compact),
            ("unfiltered after compaction and reload", unfiltered_reload),
            ("filtered after compaction and reload", filtered_reload),
        ] {
            assert!(
                recall >= 0.8,
                "{phase} recall@{k} was {recall:.3}, below the 0.80 floor"
            );
        }
        assert!(
            unfiltered_compact >= unfiltered_before - 0.2,
            "unfiltered recall collapsed after compaction: before={unfiltered_before:.3} after={unfiltered_compact:.3}"
        );
        assert!(
            filtered_compact >= filtered_before - 0.2,
            "filtered recall collapsed after compaction: before={filtered_before:.3} after={filtered_compact:.3}"
        );
        assert!(
            unfiltered_reload >= unfiltered_before - 0.2,
            "unfiltered recall collapsed after reload: before={unfiltered_before:.3} after={unfiltered_reload:.3}"
        );
        assert!(
            filtered_reload >= filtered_before - 0.2,
            "filtered recall collapsed after reload: before={filtered_before:.3} after={filtered_reload:.3}"
        );
    }

    #[test]
    fn test_compaction_all_retired_to_empty_round_trips() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let dimensions = 8usize;
        let mut store = VectorStoreInner::new(index_path.clone(), dimensions).unwrap();

        let keys: Vec<String> = (0..8).map(|i| format!("k{i}")).collect();
        let vectors: Vec<Vec<f32>> = (0..8)
            .map(|i| deterministic_vector(dimensions, i as u64 + 1))
            .collect();
        let metadata: Vec<String> = (0..8).map(|_| "{}".to_string()).collect();
        store.add_batch(&keys, &vectors, &metadata).unwrap();
        for key in &keys {
            assert!(store.remove(key).unwrap());
        }

        assert_eq!(store.count(), 0);
        assert_eq!(store.retired_count(), keys.len());
        assert_eq!(store.index.size(), keys.len());
        assert_eq!(store.retired_ratio(), 1.0);
        assert!(store.search(&vectors[0], 5).unwrap().is_empty());

        let dropped = store.compact().unwrap();
        assert_eq!(dropped, keys.len());
        assert_eq!(store.count(), 0);
        assert_eq!(store.retired_count(), 0);
        assert_eq!(store.index.size(), 0);
        assert_eq!(store.retired_ratio(), 0.0);
        assert_eq!(store.compact().unwrap(), 0);
        assert!(store.search(&vectors[0], 5).unwrap().is_empty());

        store.save().unwrap();
        let mut reloaded = VectorStoreInner::new(index_path.clone(), dimensions).unwrap();
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), 0);
        assert_eq!(reloaded.retired_count(), 0);
        assert_eq!(reloaded.index.size(), 0);
        assert_eq!(reloaded.retired_ratio(), 0.0);
        assert!(reloaded.search(&vectors[0], 5).unwrap().is_empty());

        // A store compacted to empty must still accept and publish new vectors.
        let fresh = deterministic_vector(dimensions, 99);
        reloaded.add("fresh", &fresh, "{}").unwrap();
        assert_eq!(reloaded.count(), 1);
        let results = reloaded.search(&fresh, 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "fresh");
        reloaded.save().unwrap();

        let mut final_reload = VectorStoreInner::new(index_path, dimensions).unwrap();
        final_reload.load().unwrap();
        assert_eq!(final_reload.count(), 1);
        assert_eq!(final_reload.retired_count(), 0);
        assert_eq!(final_reload.index.size(), 1);
        let results = final_reload.search(&fresh, 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "fresh");
    }

    #[test]
    fn test_compaction_copy_failure_keeps_original_graph() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b").unwrap();
        store.add("c", &[0.0, 0.0, 1.0], "meta-c").unwrap();
        assert!(store.remove("a").unwrap());

        let size_before = store.index.size();
        let retired_before = store.retired_count();
        store.fail_compaction_after = Some(1);
        let error = store.compact().unwrap_err();
        assert!(
            error.to_string().contains("injected compaction failure"),
            "unexpected compaction error: {error}"
        );
        assert_eq!(store.index.size(), size_before);
        assert_eq!(store.retired_count(), retired_before);
        assert_eq!(store.count(), 2);
        let results = store.search(&[0.0, 1.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "b");

        store.fail_compaction_after = None;
        assert_eq!(store.compact().unwrap(), 1);
        assert_eq!(store.count(), 2);
        assert_eq!(store.retired_count(), 0);
        assert_eq!(store.index.size(), 2);
        let results = store.search(&[0.0, 1.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "b");
    }

    #[test]
    fn test_compaction_rejects_inconsistent_state_without_mutating_graph() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "meta-b").unwrap();
        store.add("c", &[0.0, 0.0, 1.0], "meta-c").unwrap();
        assert!(store.remove("a").unwrap());

        // Inject an active mapping for a node the native graph never received.
        store.stored.id_to_key.insert(9999, "ghost".to_string());
        store.stored.key_to_id.insert("ghost".to_string(), 9999);
        store
            .stored
            .metadata
            .insert("ghost".to_string(), "{}".to_string());

        let size_before = store.index.size();
        let retired_before = store.retired_count();
        let error = store.compact().unwrap_err();
        assert!(
            error.to_string().contains("structure mismatch"),
            "unexpected compaction error: {error}"
        );
        assert_eq!(store.index.size(), size_before);
        assert_eq!(store.retired_count(), retired_before);
        assert_eq!(store.get_metadata("b").as_deref(), Some("meta-b"));

        store.stored.id_to_key.remove(&9999);
        store.stored.key_to_id.remove("ghost");
        store.stored.metadata.remove("ghost");

        assert_eq!(store.compact().unwrap(), 1);
        assert_eq!(store.count(), 2);
        assert_eq!(store.index.size(), 2);
        let results = store.search(&[0.0, 1.0, 0.0], 1).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "b");
    }
}
