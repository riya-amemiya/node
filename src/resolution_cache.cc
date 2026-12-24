#include "resolution_cache.h"

#include <algorithm>
#include <atomic>
#include <cstring>

#include "debug_utils-inl.h"
#include "env-inl.h"
#include "node_internals.h"
#include "util-inl.h"
#include "uv.h"
#include "zlib.h"

namespace node {

namespace {

constexpr uint32_t kMagicNumber = 0x8adfdbb3;
constexpr size_t kHeaderSize = 2 * sizeof(uint32_t);
constexpr int kMaxSymlinks = 32;
constexpr size_t kMaxResolutions = 32768;
constexpr int64_t kTimestampGranularity = 2'000'000'000;

std::atomic<uint64_t> mutation_count{0};
std::atomic<bool> memoization_disabled{false};

int64_t ToNanoseconds(const uv_timespec_t& time) {
  return static_cast<int64_t>(time.tv_sec) * 1'000'000'000 + time.tv_nsec;
}

int64_t GetCurrentTime() {
  uv_timeval64_t now;
  CHECK_EQ(uv_gettimeofday(&now), 0);
  return now.tv_sec * 1'000'000'000 + static_cast<int64_t>(now.tv_usec) * 1'000;
}

int LStat(const std::string& path, uv_stat_t* stat) {
  uv_fs_t req;
  int err = uv_fs_lstat(nullptr, &req, path.c_str(), nullptr);
  if (err == 0) *stat = req.statbuf;
  uv_fs_req_cleanup(&req);
  return err;
}

bool HasFileType(const uv_stat_t& stat, uint64_t type) {
  return (stat.st_mode & S_IFMT) == type;
}

std::string JoinPath(std::string_view directory, std::string_view name) {
  std::string result;
  result.reserve(directory.size() + 1 + name.size());
  result += directory;
  if (directory != "/") result += '/';
  result += name;
  return result;
}

uint32_t GetChecksum(std::string_view data) {
  return crc32(crc32(0L, Z_NULL, 0),
               reinterpret_cast<const Bytef*>(data.data()),
               data.size());
}

class Writer {
 public:
  template <typename T>
  void Write(T value) {
    static_assert(std::is_trivially_copyable_v<T>);
    data_.append(reinterpret_cast<const char*>(&value), sizeof(value));
  }
  void WriteString(std::string_view value) {
    Write(static_cast<uint32_t>(value.size()));
    data_ += value;
  }
  std::string& data() { return data_; }

 private:
  std::string data_;
};

class Reader {
 public:
  explicit Reader(std::string_view data) : data_(data) {}

  template <typename T>
  bool Read(T* value) {
    if (data_.size() < sizeof(T)) return false;
    memcpy(value, data_.data(), sizeof(T));
    data_.remove_prefix(sizeof(T));
    return true;
  }
  bool ReadString(std::string_view* value) {
    uint32_t size;
    if (!Read(&size) || data_.size() < size) return false;
    *value = data_.substr(0, size);
    data_.remove_prefix(size);
    return true;
  }
  bool ReadCount(uint32_t* count) {
    return Read(count) && *count <= data_.size() / sizeof(uint32_t);
  }

 private:
  std::string_view data_;
};

}  // namespace

void ResolutionCache::NotifyFileSystemMutation() {
  mutation_count.fetch_add(1, std::memory_order_relaxed);
}

void ResolutionCache::DisableMemoization() {
  memoization_disabled.store(true, std::memory_order_relaxed);
}

ResolutionCache::ResolutionCache(Environment* env,
                                 std::string_view directory,
                                 std::string_view key,
                                 bool read_only)
    : env_(env), key_(key), read_only_(read_only) {
  char name[32];
  snprintf(name, sizeof(name), "%08x.resolution", GetChecksum(key));
  filename_ = std::string(directory) + kPathSeparator + name;
}

std::string_view ResolutionCache::Intern(std::string_view value) {
  return strings_.emplace_back(value);
}

// Whether a later change is guaranteed to result in a different state.
bool ResolutionCache::IsSettled(const FileState& state) const {
  return std::max(state.mtime, state.ctime) <
         GetCurrentTime() - kTimestampGranularity;
}

void ResolutionCache::UpdateEpoch() {
  uv_metrics_t metrics;
  CHECK_EQ(uv_metrics_info(env_->event_loop(), &metrics), 0);
  const uint64_t mutations = mutation_count.load(std::memory_order_relaxed);
  if (metrics.loop_count != last_loop_count_ ||
      mutations != last_mutation_count_ ||
      memoization_disabled.load(std::memory_order_relaxed)) {
    last_loop_count_ = metrics.loop_count;
    last_mutation_count_ = mutations;
    epoch_++;
  }
}

bool ResolutionCache::CaptureEntry(const Directory& directory,
                                   std::string_view name,
                                   Entry* entry) {
  const std::string path = JoinPath(directory.path, name);
  uv_stat_t stat;
  const int err = LStat(path, &stat);
  entry->name = name;
  if (err == UV_ENOENT) {
    entry->type = EntryType::kAbsent;
    return true;
  }
  if (err != 0) return false;
  if (HasFileType(stat, S_IFDIR)) {
    entry->type = EntryType::kDirectory;
    return true;
  }
  if (HasFileType(stat, S_IFLNK)) {
    uv_fs_t req;
    const int readlink_err =
        uv_fs_readlink(nullptr, &req, path.c_str(), nullptr);
    if (readlink_err == 0) entry->target = Intern(static_cast<char*>(req.ptr));
    uv_fs_req_cleanup(&req);
    entry->type = EntryType::kSymlink;
    return readlink_err == 0;
  }
  entry->type = EntryType::kFile;
  entry->state = {stat.st_dev,
                  stat.st_ino,
                  stat.st_size,
                  ToNanoseconds(stat.st_mtim),
                  ToNanoseconds(stat.st_ctim)};
  return true;
}

bool ResolutionCache::CheckEntry(const Directory& directory,
                                 const Entry& entry) {
  Entry current{};
  if (!CaptureEntry(directory, entry.name, &current)) return false;
  switch (entry.type) {
    case EntryType::kPackageJSON:
      return current.type == EntryType::kFile && current.state == entry.state;
    case EntryType::kSymlink:
      return current.type == EntryType::kSymlink &&
             current.target == entry.target;
    default:
      return current.type == entry.type;
  }
}

bool ResolutionCache::CheckDirectory(uint32_t index) {
  Directory& directory = directories_[index];
  if (directory.stale) return false;
  if (directory.checked_epoch == epoch_) return true;

  const bool valid = [&]() {
    if (directory.parent != kNoParent && !CheckDirectory(directory.parent)) {
      return false;
    }
    uv_stat_t stat;
    if (LStat(std::string(directory.path), &stat) != 0 ||
        !HasFileType(stat, S_IFDIR)) {
      return false;
    }
    const FileState state = {stat.st_dev,
                             stat.st_ino,
                             0,
                             ToNanoseconds(stat.st_mtim),
                             ToNanoseconds(stat.st_ctim)};
    const bool unchanged = state == directory.state;
    for (const Entry& entry : directory.entries) {
      if ((!unchanged || entry.type == EntryType::kPackageJSON) &&
          !CheckEntry(directory, entry)) {
        return false;
      }
    }
    if (!unchanged) {
      const FileState settled = IsSettled(state) ? state : FileState{};
      if (!(settled == directory.state)) {
        directory.state = settled;
        dirty_ = true;
      }
    }
    return true;
  }();

  if (valid) {
    directory.checked_epoch = epoch_;
  } else {
    directory.stale = true;
    dirty_ = true;
    auto it = directory_indexes_.find(directory.path);
    if (it != directory_indexes_.end() && it->second == index) {
      directory_indexes_.erase(it);
    }
  }
  return valid;
}

std::optional<std::string_view> ResolutionCache::Lookup(std::string_view key) {
  if (!loaded_) Load();
  auto it = resolutions_.find(key);
  if (it == resolutions_.end()) return std::nullopt;
  UpdateEpoch();
  for (uint32_t index : it->second.directories) {
    if (!CheckDirectory(index)) {
      resolutions_.erase(it);
      return std::nullopt;
    }
  }
  it->second.used = true;
  return it->second.result;
}

std::optional<uint32_t> ResolutionCache::GetDirectory(std::string_view path,
                                                      uint32_t parent) {
  auto it = directory_indexes_.find(path);
  if (it != directory_indexes_.end()) {
    const uint32_t existing = it->second;
    if (CheckDirectory(existing)) return existing;
  }

  uv_stat_t stat;
  if (LStat(std::string(path), &stat) != 0 || !HasFileType(stat, S_IFDIR)) {
    return std::nullopt;
  }
  Directory directory;
  directory.path = Intern(path);
  directory.parent = parent;
  directory.state = {stat.st_dev,
                     stat.st_ino,
                     0,
                     ToNanoseconds(stat.st_mtim),
                     ToNanoseconds(stat.st_ctim)};
  if (!IsSettled(directory.state)) directory.state = {};
  directory.checked_epoch = epoch_;
  const uint32_t index = static_cast<uint32_t>(directories_.size());
  directory_indexes_[directory.path] = index;
  directories_.push_back(std::move(directory));
  return index;
}

ResolutionCache::Entry* ResolutionCache::GetEntry(uint32_t index,
                                                  std::string_view name) {
  Directory& directory = directories_[index];
  for (Entry& entry : directory.entries) {
    if (entry.name == name) return &entry;
  }
  Entry entry{};
  if (!CaptureEntry(directory, Intern(name), &entry)) return nullptr;
  return &directory.entries.emplace_back(entry);
}

// Follows the path one component at a time, like realpath() does, and collects
// the directories that determine where it leads. Only the last directory of
// every chain is collected, as checking a directory checks its parents too.
std::optional<ResolutionCache::WalkResult> ResolutionCache::Walk(
    std::string_view path,
    bool is_package_json,
    std::vector<uint32_t>* directories) {
  if (path.empty() || path[0] != '/') return std::nullopt;

  const auto collect = [directories](uint32_t index) {
    if (std::find(directories->begin(), directories->end(), index) ==
        directories->end()) {
      directories->push_back(index);
    }
  };

  std::string remaining(path);
  int symlinks = 0;

restart:
  std::string current = "/";
  uint32_t parent = kNoParent;
  size_t position = 0;
  while (true) {
    while (position < remaining.size() && remaining[position] == '/') {
      position++;
    }
    if (position == remaining.size()) {
      return WalkResult{EntryType::kDirectory, std::move(current)};
    }
    const size_t end =
        std::min(remaining.find('/', position), remaining.size());
    const std::string name = remaining.substr(position, end - position);
    if (name == "." || name == "..") return std::nullopt;
    const bool is_last = end == remaining.size();

    const std::optional<uint32_t> index = GetDirectory(current, parent);
    if (!index.has_value()) return std::nullopt;
    Entry* entry = GetEntry(*index, name);
    if (entry == nullptr) return std::nullopt;

    switch (entry->type) {
      case EntryType::kAbsent:
        collect(*index);
        return WalkResult{EntryType::kAbsent, {}};
      case EntryType::kFile:
      case EntryType::kPackageJSON:
        collect(*index);
        if (!is_last) return WalkResult{EntryType::kAbsent, {}};
        if (is_package_json && entry->type == EntryType::kFile) {
          if (!CaptureEntry(directories_[*index], entry->name, entry) ||
              entry->type != EntryType::kFile) {
            return std::nullopt;
          }
          if (std::max(entry->state.mtime, entry->state.ctime) >=
              static_cast<int64_t>(env_->time_origin_timestamp() * 1'000) -
                  kTimestampGranularity) {
            return std::nullopt;
          }
          entry->type = EntryType::kPackageJSON;
        }
        return WalkResult{EntryType::kFile, JoinPath(current, name)};
      case EntryType::kSymlink: {
        collect(*index);
        if (++symlinks > kMaxSymlinks) return std::nullopt;
        std::string_view target = entry->target;
        std::string base = "/";
        if (target.empty()) return std::nullopt;
        if (target[0] != '/') {
          base = current;
          while (target == ".." || target.starts_with("../")) {
            target.remove_prefix(std::min<size_t>(3, target.size()));
            base.resize(std::max<size_t>(base.rfind('/'), 1));
          }
        }
        std::string next = JoinPath(base, target);
        next += remaining.substr(end);
        remaining = std::move(next);
        goto restart;
      }
      case EntryType::kDirectory:
        if (is_last) {
          collect(*index);
          return WalkResult{EntryType::kDirectory, JoinPath(current, name)};
        }
        current = JoinPath(current, name);
        parent = *index;
        position = end;
        break;
    }
  }
}

bool ResolutionCache::ApplyProbe(const Probe& probe,
                                 std::vector<uint32_t>* directories) {
  if (probe.type == ProbeType::kPackageScope) {
    std::string_view directory = probe.path;
    while (true) {
      const size_t slash = directory.rfind('/');
      if (slash == std::string_view::npos) return false;
      directory = directory.substr(0, slash);
      if (directory.ends_with("/node_modules")) break;
      const std::string path = std::string(directory) + "/package.json";
      if (path == probe.extra) {
        const auto result = Walk(path, true, directories);
        return result.has_value() && result->type == EntryType::kFile;
      }
      const auto result = Walk(path, false, directories);
      if (!result.has_value() || result->type != EntryType::kAbsent) {
        return false;
      }
      if (directory.empty()) break;
    }
    return probe.extra.empty();
  }

  const auto result =
      Walk(probe.path, probe.type == ProbeType::kPackageJSON, directories);
  if (!result.has_value()) return false;
  switch (probe.type) {
    case ProbeType::kAbsent:
      return result->type == EntryType::kAbsent;
    case ProbeType::kFile:
    case ProbeType::kPackageJSON:
      return result->type == EntryType::kFile;
    case ProbeType::kDirectory:
      return result->type == EntryType::kDirectory;
    case ProbeType::kNotFile:
      return result->type != EntryType::kFile;
    case ProbeType::kRealpath:
      return result->type != EntryType::kAbsent &&
             result->real_path == probe.extra;
    default:
      return false;
  }
}

void ResolutionCache::Record(std::string_view key,
                             std::string_view result,
                             const std::vector<Probe>& probes) {
  if (read_only_ || probes.empty()) return;
  UpdateEpoch();
  Resolution resolution;
  for (const Probe& probe : probes) {
    if (!ApplyProbe(probe, &resolution.directories)) return;
  }
  resolution.result = Intern(result);
  resolution.used = true;
  resolutions_.insert_or_assign(Intern(key), std::move(resolution));
  dirty_ = true;
}

// Layout of the file, where strings are prefixed with their length:
//   [uint32_t] magic number
//   [uint32_t] checksum of the rest of the file
//   [string] key
//   [uint32_t] number of directories, followed by, for each of them:
//     [string] path
//     [uint32_t] index of the parent directory, which always comes earlier
//     [FileState] state
//     [uint32_t] number of entries, followed by, for each of them:
//       [string] name, [EntryType] type, [string] target, [FileState] state
//   [uint32_t] number of resolutions, followed by, for each of them:
//     [string] key, [string] result
//     [uint32_t] number of directories, followed by their indexes
void ResolutionCache::Load() {
  loaded_ = true;
  const int err = ReadFileSync(&data_, filename_.c_str());
  const bool success = err == 0 && Parse(data_);
  if (!success) {
    directories_.clear();
    directory_indexes_.clear();
    resolutions_.clear();
  }
  per_process::Debug(DebugCategory::COMPILE_CACHE,
                     "[compile cache] reading resolutions from %s... %s\n",
                     filename_,
                     success    ? "success"
                     : err != 0 ? uv_strerror(err)
                                : "mismatch");
}

bool ResolutionCache::Parse(std::string_view data) {
  Reader reader(data);
  uint32_t magic;
  uint32_t checksum;
  std::string_view key;
  if (!reader.Read(&magic) || magic != kMagicNumber ||
      !reader.Read(&checksum) ||
      checksum != GetChecksum(data.substr(kHeaderSize)) ||
      !reader.ReadString(&key) || key != key_) {
    return false;
  }

  uint32_t directory_count;
  if (!reader.ReadCount(&directory_count)) return false;
  directories_.reserve(directory_count);
  directory_indexes_.reserve(directory_count);
  for (uint32_t i = 0; i < directory_count; i++) {
    Directory directory;
    uint32_t entry_count;
    if (!reader.ReadString(&directory.path) ||
        !reader.Read(&directory.parent) ||
        (directory.parent != kNoParent && directory.parent >= i) ||
        !reader.Read(&directory.state) || !reader.ReadCount(&entry_count)) {
      return false;
    }
    directory.entries.resize(entry_count);
    for (Entry& entry : directory.entries) {
      if (!reader.ReadString(&entry.name) || !reader.Read(&entry.type) ||
          entry.type > EntryType::kPackageJSON ||
          !reader.ReadString(&entry.target) || !reader.Read(&entry.state)) {
        return false;
      }
    }
    directory_indexes_[directory.path] = i;
    directories_.push_back(std::move(directory));
  }

  uint32_t resolution_count;
  if (!reader.ReadCount(&resolution_count)) return false;
  resolutions_.reserve(resolution_count);
  for (uint32_t i = 0; i < resolution_count; i++) {
    std::string_view resolution_key;
    Resolution resolution;
    uint32_t count;
    if (!reader.ReadString(&resolution_key) ||
        !reader.ReadString(&resolution.result) || !reader.ReadCount(&count)) {
      return false;
    }
    resolution.directories.resize(count);
    for (uint32_t& index : resolution.directories) {
      if (!reader.Read(&index) || index >= directory_count) return false;
    }
    resolutions_.emplace(resolution_key, std::move(resolution));
  }
  return true;
}

void ResolutionCache::Persist() {
  if (!dirty_ || read_only_) return;
  dirty_ = false;

  for (Directory& directory : directories_) {
    if (directory.parent != kNoParent && directories_[directory.parent].stale) {
      directory.stale = true;
    }
  }

  const bool only_used = resolutions_.size() > kMaxResolutions;
  std::vector<const std::pair<const std::string_view, Resolution>*> kept;
  std::vector<bool> referenced(directories_.size());
  for (const auto& pair : resolutions_) {
    const Resolution& resolution = pair.second;
    if ((only_used && !resolution.used) ||
        std::any_of(resolution.directories.begin(),
                    resolution.directories.end(),
                    [this](uint32_t i) { return directories_[i].stale; })) {
      continue;
    }
    kept.push_back(&pair);
    for (uint32_t index : resolution.directories) referenced[index] = true;
  }
  for (size_t i = directories_.size(); i-- > 0;) {
    if (referenced[i] && directories_[i].parent != kNoParent) {
      referenced[directories_[i].parent] = true;
    }
  }

  Writer writer;
  writer.Write(kMagicNumber);
  writer.Write(uint32_t{0});
  writer.WriteString(key_);
  writer.Write(static_cast<uint32_t>(
      std::count(referenced.begin(), referenced.end(), true)));
  std::vector<uint32_t> new_indexes(directories_.size());
  uint32_t next_index = 0;
  for (size_t i = 0; i < directories_.size(); i++) {
    if (!referenced[i]) continue;
    const Directory& directory = directories_[i];
    new_indexes[i] = next_index++;
    writer.WriteString(directory.path);
    writer.Write(directory.parent == kNoParent ? kNoParent
                                               : new_indexes[directory.parent]);
    writer.Write(directory.state);
    writer.Write(static_cast<uint32_t>(directory.entries.size()));
    for (const Entry& entry : directory.entries) {
      writer.WriteString(entry.name);
      writer.Write(entry.type);
      writer.WriteString(entry.target);
      writer.Write(entry.type == EntryType::kPackageJSON ? entry.state
                                                         : FileState{});
    }
  }
  writer.Write(static_cast<uint32_t>(kept.size()));
  for (const auto* pair : kept) {
    writer.WriteString(pair->first);
    writer.WriteString(pair->second.result);
    writer.Write(static_cast<uint32_t>(pair->second.directories.size()));
    for (uint32_t index : pair->second.directories) {
      writer.Write(new_indexes[index]);
    }
  }

  std::string& data = writer.data();
  const uint32_t checksum =
      GetChecksum(std::string_view(data).substr(kHeaderSize));
  memcpy(data.data() + sizeof(uint32_t), &checksum, sizeof(checksum));

  const int err = [&]() {
    uv_fs_t req;
    int err =
        uv_fs_mkstemp(nullptr, &req, (filename_ + ".XXXXXX").c_str(), nullptr);
    const std::string temporary = err < 0 ? "" : req.path;
    const uv_file file = static_cast<uv_file>(req.result);
    uv_fs_req_cleanup(&req);
    if (err < 0) return err;

    size_t written = 0;
    while (written < data.size()) {
      uv_buf_t buf = uv_buf_init(data.data() + written, data.size() - written);
      err = uv_fs_write(nullptr, &req, file, &buf, 1, -1, nullptr);
      uv_fs_req_cleanup(&req);
      if (err <= 0) break;
      written += err;
    }
    const int close_err = uv_fs_close(nullptr, &req, file, nullptr);
    uv_fs_req_cleanup(&req);
    err = written < data.size() ? (err < 0 ? err : UV_EIO) : close_err;
    if (err == 0) {
      err = uv_fs_rename(
          nullptr, &req, temporary.c_str(), filename_.c_str(), nullptr);
      uv_fs_req_cleanup(&req);
    }
    if (err != 0) {
      uv_fs_unlink(nullptr, &req, temporary.c_str(), nullptr);
      uv_fs_req_cleanup(&req);
    }
    return err;
  }();
  per_process::Debug(DebugCategory::COMPILE_CACHE,
                     "[compile cache] writing %d resolutions to %s... %s\n",
                     kept.size(),
                     filename_,
                     err == 0 ? "success" : uv_strerror(err));
}

}  // namespace node
