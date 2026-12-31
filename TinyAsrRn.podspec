require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "TinyAsrRn"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = package["homepage"]
  s.license      = package["license"]
  s.authors      = package["author"]

  s.platforms    = { :ios => min_ios_version_supported }
  s.source       = { :git => "https://github.com/israr002/tinyasr.rn.git", :tag => "v#{s.version}" }

  s.source_files = "ios/*.{h,m,mm}"
  s.private_header_files = "ios/*.h"

  # Static library built from Rust by scripts/build-tinyasr.sh
  s.vendored_frameworks = "ios/Frameworks/tinyasr.xcframework"
  s.frameworks = "AVFoundation", "Foundation"
  s.libraries = "c++", "z"
  # Silero VAD (MIT) and tinylid (Apache-2.0), shared with Android
  s.resource_bundles = { "TinyAsrRn" => ["assets/*"] }

  install_modules_dependencies(s)
end
