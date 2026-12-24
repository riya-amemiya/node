#ifndef SRC_RESOLUTION_CACHE_H_
#define SRC_RESOLUTION_CACHE_H_

#if defined(NODE_WANT_INTERNALS) && NODE_WANT_INTERNALS

#include <cinttypes>
#include <deque>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "uv.h"

namespace node {
class Environment;

// Persists the results of module resolution next to the compile cache, one
// file per entry point.
//
// A resolution is only reused while everything the resolver looked at is
// unchanged. What it looked at is kept as a table of directories, each with
// the entries that were probed in it, including the ones that did not exist.
// A directory whose identity and timestamps are unchanged still has the same
// entries, so checking it takes a single lstat() no matter how many
// resolutions went through it. When the timestamps differ, the recorded
// entries are compared one by one. package.json files are always checked,
// because rewriting one in place does not touch its directory.
class ResolutionCache {
 public:
  // Keep in sync with lib/internal/modules/helpers.js.
  enum class ProbeType : uint32_t {
    // Nothing is at the path.
    kAbsent = 0,
    // Something other than a directory is at the path.
    kFile = 1,
    kDirectory = 2,
    // Nothing, or a directory, is at the path.
    kNotFile = 3,
    // `extra` is the real path of the path.
    kRealpath = 4,
    // The path is a package.json file whose contents were used.
    kPackageJSON = 5,
    // The closest package.json was looked up from the directory of the path.
    // `extra` is the one that was found, or empty.
    kPackageScope = 6,
  };

  struct Probe {
    ProbeType type;
    std::string path;
    std::string extra;
  };

  ResolutionCache(Environment* env,
                  std::string_view directory,
                  std::string_view key,
                  bool read_only);

  // The returned view is valid until the next call to Record().
  std::optional<std::string_view> Lookup(std::string_view key);
  void Record(std::string_view key,
              std::string_view result,
              const std::vector<Probe>& probes);
  void Persist();

  // To be called after this process may have changed a directory, so that
  // directories that were already checked are checked again.
  static void NotifyFileSystemMutation();
  // To be called when code that can change directories without calling
  // NotifyFileSystemMutation() is about to be loaded.
  static void DisableMemoization();

 private:
  enum class EntryType : uint32_t {
    kAbsent = 0,
    kFile = 1,
    kDirectory = 2,
    kSymlink = 3,
    kPackageJSON = 4,
  };

  struct FileState {
    uint64_t dev = 0;
    uint64_t ino = 0;
    uint64_t size = 0;
    int64_t mtime = 0;
    int64_t ctime = 0;

    bool operator==(const FileState&) const = default;
  };

  struct Entry {
    std::string_view name;
    EntryType type;
    std::string_view target;  // Only for kSymlink.
    FileState state;          // Only for kPackageJSON.
  };

  struct Directory {
    std::string_view path;
    uint32_t parent;
    // Zeroed when the timestamps are too recent to tell later changes apart.
    FileState state;
    std::vector<Entry> entries;
    uint64_t checked_epoch = 0;
    bool stale = false;
  };

  struct Resolution {
    std::string_view result;
    std::vector<uint32_t> directories;
    bool used = false;
  };

  struct WalkResult {
    EntryType type;
    std::string real_path;
  };

  static constexpr uint32_t kNoParent = UINT32_MAX;

  void Load();
  bool Parse(std::string_view data);
  void UpdateEpoch();
  bool CheckDirectory(uint32_t index);
  bool CheckEntry(const Directory& directory, const Entry& entry);
  bool CaptureEntry(const Directory& directory,
                    std::string_view name,
                    Entry* entry);
  std::optional<uint32_t> GetDirectory(std::string_view path, uint32_t parent);
  Entry* GetEntry(uint32_t directory, std::string_view name);
  std::optional<WalkResult> Walk(std::string_view path,
                                 bool is_package_json,
                                 std::vector<uint32_t>* directories);
  bool ApplyProbe(const Probe& probe, std::vector<uint32_t>* directories);
  bool IsSettled(const FileState& state) const;
  std::string_view Intern(std::string_view value);

  Environment* env_;
  std::string filename_;
  std::string key_;
  bool read_only_;
  bool loaded_ = false;
  bool dirty_ = false;

  uint64_t epoch_ = 1;
  uint64_t last_loop_count_ = 0;
  uint64_t last_mutation_count_ = 0;

  std::string data_;
  std::deque<std::string> strings_;
  std::vector<Directory> directories_;
  std::unordered_map<std::string_view, uint32_t> directory_indexes_;
  std::unordered_map<std::string_view, Resolution> resolutions_;
};

}  // namespace node

#endif  // defined(NODE_WANT_INTERNALS) && NODE_WANT_INTERNALS

#endif  // SRC_RESOLUTION_CACHE_H_
